/**
 * The Gemini Live stand-in: Google's edge replaced for the stack's harness tests and the Lab smoke
 * test, which run Runtime with no real provider key, only the placeholder their stage binds
 * (`stack/environment.ts`), which this stand-in never reads (`LOCAL_GEMINI_LIVE_STAND_IN`,
 * `worker/runtimeLocalConfiguration.ts`). Only a test stage's build selects it: `pnpm dev` and a
 * deployed Runtime never can.
 *
 * It answers in memory as Gemini's `BidiGenerateContent` session does, in its own frames, which
 * the real reader reads (`../wire.ts`), so everything from the frame up runs as in a real Run:
 *
 * - `setup` is answered with `setupComplete`;
 * - each `clientContent` turn is answered with a model turn: a short, quiet tone at 24 kHz with
 *   its transcript, sent ahead of real time as Gemini sends it, then `generationComplete` and
 *   `turnComplete` with an account, once the tone has had time to play. A farewell request
 *   (`Say exactly this sentence and nothing else: "…"`) is spoken as that sentence;
 * - a `contextUpdate` replaces the session's tools, with no reply of its own;
 * - when the setup's instructions hold `[stand-in:finish]`, it hears the participant answer once it
 *   is given the `finish` tool, calls it, and ends that turn with no audio once the call is
 *   answered, as `BLOCKING` has Gemini do, so a keyless Run closes with its farewell. Never given
 *   `finish`, it never calls it;
 * - the participant's audio is taken and never heard: no other participant speaks;
 * - a close ends the session.
 *
 * Piece: providers/geminiLive (test support)
 * Implements: none
 */
import { Effect, Layer, Option, Schema } from "effect";
import {
  GeminiLiveConnector,
  type GeminiLink,
  type GeminiLiveConnection,
  type GeminiLiveConnectorLayer,
} from "../connection.ts";

/** What a session tells its owner. */
type GeminiListener = Parameters<GeminiLiveConnection["open"]>[0]["listener"];
import { readServerFrame } from "../wire.ts";

/** The marker in a setup's instructions that has the participant answer, then `finish` called. */
const finishMarker = "[stand-in:finish]";

/** What the stand-in hears the participant answer under the marker. */
const standInAnswer = "An answer the stand-in heard.";

/** The words the stand-in speaks for a reply of its own. */
const standInReply = "Hello from the Gemini Live stand-in.";

/** How long a reply's tone lasts, and the size of each frame Gemini would send. */
const replyMs = 1_200;
const frameMs = 120;
const sampleRate = 24_000;

const ClientMessage = Schema.Struct({
  setup: Schema.optional(
    Schema.Struct({
      systemInstruction: Schema.optional(
        Schema.Struct({ parts: Schema.Array(Schema.Struct({ text: Schema.String })) }),
      ),
    }),
  ),
  clientContent: Schema.optional(
    Schema.Struct({
      turns: Schema.Array(
        Schema.Struct({ parts: Schema.Array(Schema.Struct({ text: Schema.String })) }),
      ),
    }),
  ),
  contextUpdate: Schema.optional(
    Schema.Struct({
      tools: Schema.Struct({
        tools: Schema.Array(
          Schema.Struct({
            functionDeclarations: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        ),
      }),
    }),
  ),
  toolResponse: Schema.optional(
    Schema.Struct({ functionResponses: Schema.Array(Schema.Struct({ id: Schema.String })) }),
  ),
});

const decodeClientMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ClientMessage));

/** A server message as the stand-in sends it. */
type ServerMessage = Readonly<{
  setupComplete?: Readonly<Record<never, never>>;
  serverContent?: Readonly<{
    modelTurn?: Readonly<{
      parts: readonly Readonly<{ inlineData: Readonly<{ mimeType: string; data: string }> }>[];
    }>;
    outputTranscription?: Readonly<{ text: string }>;
    inputTranscription?: Readonly<{ text: string }>;
    generationComplete?: boolean;
    turnComplete?: boolean;
  }>;
  usageMetadata?: typeof usage;
  voiceActivity?: Readonly<{ type: "ACTIVITY_START" | "ACTIVITY_END" }>;
  toolCall?: Readonly<{ functionCalls: readonly Readonly<{ id: string; name: string }>[] }>;
}>;

const farewellRequest = /^Say exactly this sentence and nothing else: "(.*)"$/su;

/** One frame of the tone, quiet, as base64 PCM16 LE. */
function toneFrame(index: number): string {
  const samples = (sampleRate * frameMs) / 1000;
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);

  for (let sample = 0; sample < samples; sample += 1) {
    const t = (index * samples + sample) / sampleRate;
    view.setInt16(sample * 2, Math.round(Math.sin(2 * Math.PI * 440 * t) * 2_000), true);
  }

  let binary = "";

  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary);
}

const usage = {
  promptTokenCount: 12,
  responseTokenCount: 30,
  totalTokenCount: 42,
  promptTokensDetails: [{ modality: "TEXT", tokenCount: 12 }],
  responseTokensDetails: [{ modality: "AUDIO", tokenCount: 30 }],
};

/** A session in memory, answering as Gemini does. */
function standInSession(listener: GeminiListener): GeminiLink {
  let closed = false;
  /** The marker's call of `finish` is still to come. */
  let finishes = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  /** The turn that called `finish` waits for the call's answer. */
  let awaitingAnswer = false;

  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);

      if (!closed) run();
    }, ms);
    timers.add(timer);
  };

  /** A server message, as Gemini frames it: binary UTF-8 JSON, read by the real reader. */
  const emit = (message: ServerMessage) => {
    if (closed) return;
    const read = readServerFrame(new TextEncoder().encode(JSON.stringify(message)).buffer);

    if (read.ok && read.events.length > 0) listener.frame(read.events, read.kinds);
  };

  const endTurn = () => {
    emit({ serverContent: { generationComplete: true } });
    emit({ serverContent: { turnComplete: true }, usageMetadata: usage });
  };

  const speak = (words: string) => {
    const frames = replyMs / frameMs;

    for (let index = 0; index < frames; index += 1)
      emit({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: toneFrame(index) } }],
          },
          ...(index === 0 ? { outputTranscription: { text: words } } : {}),
        },
      });

    later(replyMs, endTurn);
  };

  const answer = (text: string) => {
    const farewell = farewellRequest.exec(text)?.[1];

    speak(farewell ?? standInReply);
  };

  /** The participant answers the opening, and Gemini calls `finish` at their turn's end. */
  const hearAnswer = () => {
    emit({ voiceActivity: { type: "ACTIVITY_START" } });
    emit({ serverContent: { inputTranscription: { text: standInAnswer } } });
    emit({ voiceActivity: { type: "ACTIVITY_END" } });
    awaitingAnswer = true;
    emit({ toolCall: { functionCalls: [{ id: "stand-in-finish-1", name: "finish" }] } });
  };

  return {
    send(message) {
      if (closed) return false;
      const read = decodeClientMessage(JSON.stringify(message));

      if (Option.isNone(read)) return true;
      const { setup, clientContent, contextUpdate, toolResponse } = read.value;

      if (setup !== undefined) {
        finishes =
          setup.systemInstruction?.parts.some((part) => part.text.includes(finishMarker)) === true;
        // Gemini answers after a round trip, never within the send.
        later(0, () => emit({ setupComplete: {} }));
      }

      const text = clientContent?.turns.at(-1)?.parts.at(-1)?.text;

      if (text !== undefined) later(50, () => answer(text));

      const given = contextUpdate?.tools.tools.flatMap((tool) => tool.functionDeclarations) ?? [];

      if (finishes && given.some((tool) => tool.name === "finish")) {
        finishes = false;
        later(50, hearAnswer);
      }

      if (toolResponse !== undefined && awaitingAnswer) {
        awaitingAnswer = false;
        later(50, endTurn);
      }

      return true;
    },
    close() {
      closed = true;

      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

/** The stand-in at Google's edge, as Gemini Live's connection. */
export const geminiLiveStandIn: GeminiLiveConnectorLayer = Layer.succeed(
  GeminiLiveConnector,
  GeminiLiveConnector.of({
    open: ({ listener }) => Effect.sync(() => ({ ok: true, link: standInSession(listener) })),
    modelVersion: () => Effect.succeed("stand-in"),
  }),
);
