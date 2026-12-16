/**
 * Cascade's connection: its three parts' providers as one service, which a Run's driver reaches
 * them through. The real one (`cascadeConnector`) opens Soniox's speech-to-text and
 * text-to-speech WebSockets with the platform's `fetch`, and streams Cerebras's replies with
 * Effect's fetch client over the same transport; the stand-in the stack's harness tests build
 * Runtime with answers in memory (`testing/standIn.ts`).
 *
 * Piece: providers/cascade
 * Implements: none
 * I/O: Soniox's WebSockets and Cerebras's API.
 */
import { Context, Effect, Layer, type Stream } from "effect";
import { providerHttpClient, providerHttpClientOver } from "../providerHttpClient.ts";
import {
  cerebrasReply,
  type LanguageModelEvent,
  type LanguageModelFailed,
} from "./cerebrasChatCompletions.ts";
import type { LanguageModelRequest } from "./cerebrasWire.ts";
import type {
  CerebrasSettings,
  SonioxSpeechInputSettings,
  SonioxSpeechOutputSettings,
} from "./settings.ts";
import type { Opening } from "./socket.ts";
import {
  openSonioxRecognition,
  type RecognitionLink,
  type RecognitionListener,
} from "./sonioxSpeechInput.ts";
import {
  openSonioxSynthesis,
  type SynthesisLink,
  type SynthesisListener,
} from "./sonioxSpeechOutput.ts";

export type CascadeConnection = Readonly<{
  /** Opens a recognition stream in the Run's language, by `deadlineAt`. */
  openRecognition(
    input: Readonly<{
      apiKey: string;
      settings: SonioxSpeechInputSettings;
      language: string;
      deadlineAt: number;
      listener: RecognitionListener;
    }>,
  ): Effect.Effect<Opening<RecognitionLink>>;
  /** Opens one output's synthesis stream in the Run's language, by `deadlineAt`. */
  openSynthesis(
    input: Readonly<{
      apiKey: string;
      settings: SonioxSpeechOutputSettings;
      language: string;
      deadlineAt: number;
      listener: SynthesisListener;
    }>,
  ): Effect.Effect<Opening<SynthesisLink>>;
  /** Streams one reply; interrupting the stream cancels it. */
  respond(
    input: Readonly<{
      apiKey: string;
      settings: CerebrasSettings;
      request: LanguageModelRequest;
    }>,
  ): Stream.Stream<LanguageModelEvent, LanguageModelFailed>;
}>;

/** Cascade's connection as a service: the providers', or the stand-in's. */
export class CascadeConnector extends Context.Service<CascadeConnector, CascadeConnection>()(
  "providers/cascade/CascadeConnector",
) {}

export type CascadeConnectorLayer = Layer.Layer<CascadeConnector>;

/** Soniox and Cerebras over `transport`, the platform's `fetch` unless a caller injects one. */
export function cascadeConnector(transport: typeof fetch = fetch): CascadeConnectorLayer {
  return Layer.effect(
    CascadeConnector,
    Effect.map(providerHttpClient, (client) =>
      CascadeConnector.of({
        openRecognition: (input) => openSonioxRecognition(transport, input),
        openSynthesis: (input) => openSonioxSynthesis(transport, input),
        respond: (input) => cerebrasReply(client, input),
      }),
    ),
  ).pipe(Layer.provide(providerHttpClientOver(transport)));
}
