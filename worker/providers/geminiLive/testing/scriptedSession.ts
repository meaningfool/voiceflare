/**
 * Test support: Google's edge as a test plays it. The session opens at once and says only what the
 * test has it say, in Gemini's own server messages, which the real reader reads (`../wire.ts`); it
 * takes what Runtime sends and answers none of it.
 *
 * Piece: providers/geminiLive (test support)
 * Implements: none
 */
import { Effect, Layer, Schema } from "effect";
import { GeminiLiveConnector, type GeminiLiveConnection } from "../connection.ts";
import { readServerFrame } from "../wire.ts";

type Listener = Parameters<GeminiLiveConnection["open"]>[0]["listener"];

const text = Schema.Struct({ text: Schema.String });

/** One server message, as a test has Gemini say it. */
export const scriptedMessage = Schema.Struct({
  setupComplete: Schema.optionalKey(Schema.Struct({})),
  voiceActivity: Schema.optionalKey(
    Schema.Struct({ type: Schema.Literals(["ACTIVITY_START", "ACTIVITY_END"]) }),
  ),
  serverContent: Schema.optionalKey(
    Schema.Struct({
      modelTurn: Schema.optionalKey(
        Schema.Struct({
          parts: Schema.Array(
            Schema.Struct({
              inlineData: Schema.Struct({ mimeType: Schema.String, data: Schema.String }),
            }),
          ),
        }),
      ),
      inputTranscription: Schema.optionalKey(text),
      outputTranscription: Schema.optionalKey(text),
      interrupted: Schema.optionalKey(Schema.Literal(true)),
      generationComplete: Schema.optionalKey(Schema.Literal(true)),
      turnComplete: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** The model's calls of tools, by their ids and names, as Gemini frames them. */
  toolCall: Schema.optionalKey(
    Schema.Struct({
      functionCalls: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    }),
  ),
});

export type ScriptedMessage = typeof scriptedMessage.Type;

/** The session's connection, and what has it say one server message, as Gemini frames it. */
export function scriptedGemini() {
  let listener: Listener | null = null;

  return {
    connection: Layer.succeed(
      GeminiLiveConnector,
      GeminiLiveConnector.of({
        open: (input) =>
          Effect.sync(() => {
            listener = input.listener;

            return { ok: true, link: { send: () => true, close: () => undefined } };
          }),
        modelVersion: () => Effect.succeed("scripted"),
      }),
    ),
    say(message: ScriptedMessage) {
      const read = readServerFrame(JSON.stringify(message));

      if (listener === null || !read.ok) throw new Error("Gemini's session cannot say this");

      if (read.events.length > 0) listener.frame(read.events, read.kinds);
    },
  };
}
