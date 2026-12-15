// Cascade's real provider adapters on workerd, as Runtime's Worker runs them, for the provider
// adapter tests (`providerAdapters.*.platform.test.ts`). Each request names one probe and the
// fake providers' origin (`fakeProviders.worker.testing.ts`): the adapter's transport is the
// platform's own `fetch`, with each provider's host replaced by that origin and the probe's
// scenario named in a header, and the probe answers with what the adapter reported.
//
// - `stt`: a recognition stream in French, sent two frames, finalized, then closed.
// - `tts`: one output's speech in French, sent its text in two pieces, then ended; or, with
//   `cancel`, cancelled after its first piece.
// - `llm`: one reply, with the conversation and a tool, collected or failed.
import { Effect, Stream } from "effect";
import { cascadeConnector, CascadeConnector } from "./connection.ts";
import { cascadeRecommendedSettings } from "./settings.ts";
import type { RecognitionPiece } from "./sonioxWire.ts";

/** The platform's `fetch`, with each provider's host replaced by the fake providers' origin. */
function towards(origin: string, scenario: string): typeof fetch {
  return (input, init) => {
    const requested = new URL(input instanceof Request ? input.url : input);
    const target = new URL(requested.pathname, origin);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    headers.set("x-scenario", scenario);

    return input instanceof Request
      ? fetch(new Request(target, input), { ...init, headers })
      : fetch(target, { ...init, headers });
  };
}

const connectionOver = (transport: typeof fetch) =>
  Effect.runPromise(Effect.provide(Effect.service(CascadeConnector), cascadeConnector(transport)));

const deadline = () => Date.now() + 5_000;

async function recognize(transport: typeof fetch): Promise<Response> {
  const connection = await connectionOver(transport);
  const heard: RecognitionPiece[] = [];
  const lost: string[] = [];
  let ended: () => void = () => undefined;
  let finalized: () => void = () => undefined;
  const turnEnded = new Promise<void>((resolve) => (ended = resolve));
  const settled = new Promise<void>((resolve) => (finalized = resolve));

  const opening = await Effect.runPromise(
    connection.openRecognition({
      apiKey: "soniox-probe-key",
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

async function speak(transport: typeof fetch, cancel: boolean): Promise<Response> {
  const connection = await connectionOver(transport);
  const audio: number[] = [];
  const words: unknown[] = [];
  const lost: string[] = [];
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (end = resolve));

  const opening = await Effect.runPromise(
    connection.openSynthesis({
      apiKey: "soniox-probe-key",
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

async function reply(transport: typeof fetch): Promise<Response> {
  const connection = await connectionOver(transport);

  const outcome = await Effect.runPromise(
    Stream.runCollect(
      connection.respond({
        apiKey: "cerebras-probe-key",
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
    const transport = towards(params.get("fake") ?? "", params.get("scenario") ?? "");

    switch (params.get("probe") ?? "") {
      case "stt":
        return await recognize(transport);
      case "tts":
        return await speak(transport, params.get("cancel") === "yes");
      case "llm":
        return await reply(transport);
      default:
        return new Response("no such probe", { status: 400 });
    }
  },
} satisfies ExportedHandler;
