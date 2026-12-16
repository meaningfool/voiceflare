// Gemini Live's real connection on workerd, as Runtime's Worker runs it, for the connection test
// (`connection.platform.test.ts`). Each request names one probe and its scenario. The connection
// uses its default transport, the platform's own `fetch`, which the platform sends to the fake
// Google (`fakeGoogle.worker.testing.ts`) as the Worker's outbound service; the scenario travels as
// the key, which the fake reads, and the probe answers with what the connection reported.
//
// - `session`: opens a session by a deadline 5 s away, unless `deadlineMs` says otherwise, sends
//   the setup, waits for Gemini's first frame or the session's loss, then closes it.
// - `model`: reads the model's resolved version.
import { Effect } from "effect";
import { geminiLiveConnector, GeminiLiveConnector } from "./connection.ts";
import { setupMessage, type GeminiEvent } from "./wire.ts";

/** A Run's setup, as the driver sends it first. */
const setup = setupMessage({
  instructions: "<instructions>",
  voiceName: "Kore",
  languageCode: "fr-FR",
  turns: {
    activityHandling: "NO_INTERRUPTION",
    endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
    silenceDurationMs: 2_000,
  },
});

/** The key a scenario's requests carry, which names the scenario to the fake Google. */
const keyOf = (scenario: string) => `probe-key-${scenario}`;

const connection = () =>
  Effect.runPromise(Effect.provide(Effect.service(GeminiLiveConnector), geminiLiveConnector()));

async function session(scenario: string, deadlineMs: number): Promise<Response> {
  const gemini = await connection();
  const frames: { events: readonly GeminiEvent[]; kinds: readonly string[] }[] = [];
  const lost: { code: number; reason: string }[] = [];
  let heard: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => (heard = resolve));

  const opening = await Effect.runPromise(
    gemini.open({
      apiKey: keyOf(scenario),
      deadlineAt: Date.now() + deadlineMs,
      listener: {
        frame: (events, kinds) => {
          frames.push({ events, kinds });
          heard();
        },
        lost: (code, reason) => {
          lost.push({ code, reason });
          heard();
        },
      },
    }),
  );

  if (!opening.ok) return Response.json({ opening });
  const sent = opening.link.send(setup);
  await answered;

  // A close Gemini sends after its first frame arrives in a later event: wait for the session to
  // settle, then close it as its owner does.
  if (scenario === "closed" && lost.length === 0)
    await new Promise<void>((resolve) => (heard = resolve));
  opening.link.close();
  const sentAfterClose = opening.link.send(setup);

  return Response.json({ sent, frames, lost, sentAfterClose });
}

async function model(scenario: string): Promise<Response> {
  const gemini = await connection();

  return Response.json({ version: await Effect.runPromise(gemini.modelVersion(keyOf(scenario))) });
}

export default {
  async fetch(request) {
    const query = new URL(request.url).searchParams;
    const scenario = query.get("scenario") ?? "";

    switch (query.get("probe") ?? "") {
      case "session":
        return await session(scenario, Number(query.get("deadlineMs") ?? 5_000));
      case "model":
        return await model(scenario);
      default:
        return new Response("no such probe", { status: 400 });
    }
  },
} satisfies ExportedHandler;
