/**
 * Cascade's connection: its parts' providers as one service, which a Run's driver reaches them
 * through, each operation on the provider its settings name. The real one (`cascadeConnector`)
 * opens Soniox's and Gradium's speech-to-text and text-to-speech WebSockets with the platform's
 * `fetch`, streams Cerebras's and OpenAI's replies, and asks Cerebras's, OpenAI's or TypeSafe's
 * decision model its observations, with Effect's fetch client over the same transport; the
 * stand-in the stack's harness tests build Runtime with answers in memory, whichever providers the
 * settings name (`testing/standIn.ts`).
 *
 * An observation (`observe`) is apart from a reply (`respond`): it never streams and never offers
 * a tool, and answers the questions it is asked, each a boolean, with the decision model's tokens.
 * Each call is one attempt; the driver asks again as `withObservationRetry` says
 * (`decisionModel.ts`).
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Soniox's and Gradium's WebSockets, and Cerebras's, OpenAI's and TypeSafe's APIs.
 */
import { Context, Effect, Layer, Redacted, type Stream } from "effect";
import { providerHttpClient, providerHttpClientOver } from "../providerHttpClient.ts";
import { cerebrasReply } from "./cerebrasChatCompletions.ts";
import { cerebrasObserve } from "./cerebrasObservation.ts";
import type {
  DecisionModelAnswered,
  DecisionModelFailed,
  DecisionModelRequest,
} from "./decisionModel.ts";
import { openGradiumRecognition } from "./gradiumSpeechInput.ts";
import { openGradiumSynthesis } from "./gradiumSpeechOutput.ts";
import type {
  LanguageModelEvent,
  LanguageModelFailed,
  LanguageModelRequest,
} from "./languageModel.ts";
import { openaiObserve } from "./openaiObservation.ts";
import { openaiReply } from "./openaiResponses.ts";
import type {
  DecisionModelSettings,
  LanguageModelSettings,
  SpeechInputSettings,
  SpeechOutputSettings,
} from "./settings.ts";
import type { Opening } from "./socket.ts";
import { openSonioxRecognition } from "./sonioxSpeechInput.ts";
import { openSonioxSynthesis } from "./sonioxSpeechOutput.ts";
import { typesafeObserve } from "./typesafeObservation.ts";
import type {
  RecognitionLink,
  RecognitionListener,
  SynthesisLink,
  SynthesisListener,
} from "./speech.ts";

export type CascadeConnection = Readonly<{
  /** Opens a recognition stream in the Run's language, by `deadlineAt`. */
  openRecognition(
    input: Readonly<{
      apiKey: Redacted.Redacted<string>;
      settings: SpeechInputSettings;
      language: string;
      deadlineAt: number;
      listener: RecognitionListener;
    }>,
  ): Effect.Effect<Opening<RecognitionLink>>;
  /** Opens one output's synthesis stream in the Run's language, by `deadlineAt`. */
  openSynthesis(
    input: Readonly<{
      apiKey: Redacted.Redacted<string>;
      settings: SpeechOutputSettings;
      language: string;
      deadlineAt: number;
      listener: SynthesisListener;
    }>,
  ): Effect.Effect<Opening<SynthesisLink>>;
  /** Streams one reply; interrupting the stream cancels it. */
  respond(
    input: Readonly<{
      apiKey: Redacted.Redacted<string>;
      settings: LanguageModelSettings;
      request: LanguageModelRequest;
    }>,
  ): Stream.Stream<LanguageModelEvent, LanguageModelFailed>;
  /**
   * Asks the decision model one observation's questions, once: interrupting it aborts the request.
   */
  observe(
    input: Readonly<{
      apiKey: Redacted.Redacted<string>;
      settings: DecisionModelSettings;
      request: DecisionModelRequest;
    }>,
  ): Effect.Effect<DecisionModelAnswered, DecisionModelFailed>;
}>;

/** Cascade's connection as a service: the providers', or the stand-in's. */
export class CascadeConnector extends Context.Service<CascadeConnector, CascadeConnection>()(
  "providers/cascade/CascadeConnector",
) {}

export type CascadeConnectorLayer = Layer.Layer<CascadeConnector>;

/**
 * Soniox, Gradium, Cerebras, OpenAI and TypeSafe over `transport`, the platform's `fetch` unless a
 * caller injects one: each operation goes to the provider its settings name, an observation to the
 * decision model's.
 */
export function cascadeConnector(transport: typeof fetch = fetch): CascadeConnectorLayer {
  return Layer.effect(
    CascadeConnector,
    Effect.map(providerHttpClient, (client) =>
      CascadeConnector.of({
        openRecognition: ({ settings, ...input }) =>
          settings.provider === "soniox"
            ? openSonioxRecognition(transport, { ...input, settings })
            : openGradiumRecognition(transport, { ...input, settings }),
        openSynthesis: ({ settings, ...input }) =>
          settings.provider === "soniox"
            ? openSonioxSynthesis(transport, { ...input, settings })
            : openGradiumSynthesis(transport, { ...input, settings }),
        respond: ({ settings, ...input }) =>
          settings.provider === "cerebras"
            ? cerebrasReply(client, { ...input, settings })
            : openaiReply(client, { ...input, settings }),
        observe: ({ settings, ...input }) =>
          settings.provider === "cerebras"
            ? cerebrasObserve(client, { ...input, settings })
            : settings.provider === "openai"
              ? openaiObserve(client, { ...input, settings })
              : typesafeObserve(client, { ...input, settings }),
      }),
    ),
  ).pipe(Layer.provide(providerHttpClientOver(transport)));
}
