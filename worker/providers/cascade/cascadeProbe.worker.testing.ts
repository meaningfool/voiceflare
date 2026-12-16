// Cascade's real provider adapters on workerd, as Runtime's Worker runs them, for the provider
// adapter tests (`providerAdapters.*.platform.test.ts`). Each request names one probe and its
// scenario. The adapters use their default transport, the platform's own `fetch`, which the
// platform sends to the fake providers (`fakeProviders.worker.testing.ts`) as the Worker's outbound
// service; the scenario travels as the key, which the fake reads, and the probe answers with what
// the adapter reported.
//
// - `stt`: a recognition stream in French, sent two frames, finalized, then closed.
// - `tts`: one output's speech in French, sent its text in two pieces, then ended; or, with
//   `cancel`, cancelled after its first piece.
// - `llm`: one reply, with the conversation and a tool, collected or failed.
import { Effect, Stream } from "effect";
import { cascadeConnector, CascadeConnector } from "./connection.ts";
import { cascadeRecommendedSettings } from "./settings.ts";
import type { RecognitionPiece } from "./sonioxWire.ts";

/** The key a scenario's requests carry, which names the scenario to the fake providers. */
const keyOf = (scenario: string) => `probe-key-${scenario}`;

const connection = () =>
  Effect.runPromise(Effect.provide(Effect.service(CascadeConnector), cascadeConnector()));

const deadline = () => Date.now() + 5_000;

async function recognize(scenario: string): Promise<Response> {
  const cascade = await connection();
  const heard: RecognitionPiece[] = [];
  const lost: string[] = [];
  let ended: () => void = () => undefined;
  let finalized: () => void = () => undefined;
  const turnEnded = new Promise<void>((resolve) => (ended = resolve));
  const settled = new Promise<void>((resolve) => (finalized = resolve));

  const opening = await Effect.runPromise(
    cascade.openRecognition({
      apiKey: keyOf(scenario),
      settings: cascadeRecommendedSettings.speechInput,
      language: "fr",
      deadlineAt: deadline(),
      listener: {
        heard: (pieces) => {
          heard.push(...pieces);

          if (pieces.some((piece) => piece.kind === "endpoint")) ended();

          if (pieces.some((piece) => piece.kind === "finalized")) finalized();
        },
        lost: (code) => lost.push(code),
      },
    }),
  );

  if (!opening.ok) return Response.json({ opening });
  const sent = [opening.link.send(new Uint8Array(640)), opening.link.send(new Uint8Array(640))];
  await turnEnded;
  const finalizing = opening.link.finalize();
  await settled;
  opening.link.close();

  return Response.json({ sent, finalizing, heard, lost });
}

async function speak(scenario: string, cancel: boolean): Promise<Response> {
  const cascade = await connection();
  const audio: number[] = [];
  const words: unknown[] = [];
  const lost: string[] = [];
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (end = resolve));

  const opening = await Effect.runPromise(
    cascade.openSynthesis({
      apiKey: keyOf(scenario),
      settings: { ...cascadeRecommendedSettings.speechOutput, voice: "Manon" },
      language: "fr",
      deadlineAt: deadline(),
      listener: {
        audio: (pcm) => audio.push(pcm.byteLength),
        words: (spoken) => words.push(...spoken),
        ended: end,
        lost: (code) => lost.push(code),
      },
    }),
  );

  if (!opening.ok) return Response.json({ opening });
  opening.link.text("Bonjour ");

  if (cancel) {
    opening.link.cancel();

    return Response.json({ audio, words, lost });
  }

  opening.link.text("le monde.");
  opening.link.end();
  await ended;

  return Response.json({ audio, words, lost, ended: true });
}

async function reply(scenario: string): Promise<Response> {
  const cascade = await connection();

  const outcome = await Effect.runPromise(
    Stream.runCollect(
      cascade.respond({
        apiKey: keyOf(scenario),
        settings: { ...cascadeRecommendedSettings.languageModel, reasoningEffort: "medium" },
        request: {
          instructions: "<instructions>",
          history: [
            { role: "agent", text: "Hello." },
            { role: "participant", text: "Hi." },
          ],
          tools: [{ name: "finish", description: "<finish>" }],
        },
      }),
    ).pipe(
      Effect.map((events) => ({ events: [...events] })),
      Effect.catchTag("LanguageModelFailed", ({ code }) => Effect.succeed({ failed: code })),
    ),
  );

  return Response.json(outcome);
}

export default {
  async fetch(request) {
    const params = new URL(request.url).searchParams;
    const scenario = params.get("scenario") ?? "";

    switch (params.get("probe") ?? "") {
      case "stt":
        return await recognize(scenario);
      case "tts":
        return await speak(scenario, params.get("cancel") === "yes");
      case "llm":
        return await reply(scenario);
      default:
        return new Response("no such probe", { status: 400 });
    }
  },
} satisfies ExportedHandler;
