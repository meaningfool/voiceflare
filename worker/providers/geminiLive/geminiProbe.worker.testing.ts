// Gemini Live's real connection on workerd, as Runtime's Worker runs it, for the connection test
// (`connection.platform.test.ts`). Each request names one probe and its scenario. The connection
// uses its default transport, the platform's own `fetch`, which the platform sends to the fake
// Google (`fakeGoogle.worker.testing.ts`) as the Worker's outbound service; the scenario travels as
// the key, which the fake reads, and the probe answers with what the connection reported.
//
// - `session`: opens a session by a deadline 5 s away, unless `deadlineMs` says otherwise, sends
//   the setup, waits for Gemini's first frame or the session's loss, then closes it.
// - `late`: opens a session whose upgrade reply arrives only once the opening has ended, by its
//   deadline or, with `ending=interrupted`, by an interruption.
// - `model`: reads the model's resolved version.
import { Effect, Exit, Fiber, Redacted } from "effect";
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
const keyOf = (scenario: string) => Redacted.make(`probe-key-${scenario}`);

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

async function late(scenario: string, interrupted: boolean): Promise<Response> {
  let upgraded: () => void = () => undefined;
  const requestUpgraded = new Promise<void>((resolve) => (upgraded = resolve));
  let end: () => void = () => undefined;
  const openingEnded = new Promise<void>((resolve) => (end = resolve));
  let reply: Promise<Response> | null = null;

  // A transport that ignores the abort: it keeps the platform's upgrade reply, and hands it over
  // once the opening has ended.
  const transport: typeof fetch = (input, init) => {
    const { signal: _ignored, ...request } = init ?? {};

    reply = fetch(input, request).then(async (response) => {
      upgraded();
      await openingEnded;

      return response;
    });

    return reply;
  };

  const gemini = await Effect.runPromise(
    Effect.provide(Effect.service(GeminiLiveConnector), geminiLiveConnector(transport)),
  );

  const opening = Effect.runFork(
    gemini.open({
      apiKey: keyOf(scenario),
      deadlineAt: Date.now() + (interrupted ? 5_000 : 300),
      listener: { frame: () => undefined, lost: () => undefined },
    }),
  );

  await requestUpgraded;

  if (interrupted) await Effect.runPromise(Fiber.interrupt(opening));
  const exit = await Effect.runPromise(Fiber.await(opening));
  end();
  await reply;

  return Response.json(Exit.isSuccess(exit) ? { opening: exit.value } : { interrupted: true });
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
      case "late":
        return await late(scenario, query.get("ending") === "interrupted");
      case "model":
        return await model(scenario);
      default:
        return new Response("no such probe", { status: 400 });
    }
  },
} satisfies ExportedHandler;
