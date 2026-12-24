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
// - `llm`: one reply, with the conversation and a tool, collected or failed; or, with `opening`,
//   the opening's, with no conversation and no tool.
// - `observe`: one observation, whether the step is complete and whether the participant wants to
//   stop, after two of the participant's turns, asked through the decision models' retry policy as
//   the driver asks it: its answers or its failure, and each retry. On TypeSafe's Jev, at the
//   `threshold` the probe names, 0.5 unless it names one.
//
// Each runs on the part's first provider, Soniox's or Cerebras's, or on the one `provider`
// names, at the settings it recommends, by a deadline 5 s away unless `deadlineMs` says otherwise.
import { Effect, Redacted, Stream } from "effect";
import { cascadeConnector, CascadeConnector } from "./connection.ts";
import { withObservationRetry } from "./decisionModel.ts";
import {
  cerebrasDecisionRecommended,
  cerebrasRecommended,
  gradiumSpeechInputRecommended,
  openaiDecisionRecommended,
  openaiRecommended,
  sonioxSpeechInputRecommended,
  sonioxSpeechOutputRecommended,
  typesafeDecisionRecommended,
  type DecisionModelSettings,
  type LanguageModelSettings,
  type SpeechInputSettings,
  type SpeechOutputSettings,
} from "./settings.ts";
import type { RecognitionPiece } from "./speech.ts";

/** The key a scenario's requests carry, which names the scenario to the fake providers. */
const keyOf = (scenario: string) => Redacted.make(`probe-key-${scenario}`);

const connection = () =>
  Effect.runPromise(Effect.provide(Effect.service(CascadeConnector), cascadeConnector()));

/** A stream's loss, as its listener was told it: its code and reason. */
type Loss = Readonly<{ code: string; reason: string }>;

/**
 * What a probe was asked: its scenario, the part's provider, the opening's deadline and, for
 * TypeSafe's decision model, its threshold.
 */
type ProbeParams = Readonly<{
  scenario: string;
  provider: string;
  deadlineMs: number;
  threshold: number;
}>;

const deadline = (params: ProbeParams) => Date.now() + params.deadlineMs;

const speechInputOf = (provider: string): SpeechInputSettings =>
  provider === "gradium" ? gradiumSpeechInputRecommended : sonioxSpeechInputRecommended;

// French speech: Soniox's voices each speak it; Gradium's Manon does.
const speechOutputOf = (provider: string): SpeechOutputSettings =>
  provider === "gradium"
    ? { provider: "gradium", model: "default", voice: "Manon" }
    : { ...sonioxSpeechOutputRecommended, voice: "Manon" };

const languageModelOf = (provider: string): LanguageModelSettings =>
  provider === "openai"
    ? { ...openaiRecommended, reasoningEffort: "medium" }
    : { ...cerebrasRecommended, reasoningEffort: "medium" };

async function recognize(params: ProbeParams): Promise<Response> {
  const { scenario } = params;
  const cascade = await connection();
  const heard: RecognitionPiece[] = [];
  const lost: Loss[] = [];
  let ended: () => void = () => undefined;
  let finalized: () => void = () => undefined;
  const turnEnded = new Promise<void>((resolve) => (ended = resolve));
  const settled = new Promise<void>((resolve) => (finalized = resolve));

  const opening = await Effect.runPromise(
    cascade.openRecognition({
      apiKey: keyOf(scenario),
      settings: speechInputOf(params.provider),
      language: "fr",
      deadlineAt: deadline(params),
      listener: {
        heard: (pieces) => {
          heard.push(...pieces);

          if (pieces.some((piece) => piece.kind === "endpoint")) ended();

          if (pieces.some((piece) => piece.kind === "finalized")) finalized();
        },
        lost: (code, reason) => lost.push({ code, reason }),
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

async function speak(params: ProbeParams, cancel: boolean): Promise<Response> {
  const { scenario } = params;
  const cascade = await connection();
  const audio: number[] = [];
  const words: unknown[] = [];
  const lost: Loss[] = [];
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (end = resolve));

  const opening = await Effect.runPromise(
    cascade.openSynthesis({
      apiKey: keyOf(scenario),
      settings: speechOutputOf(params.provider),
      language: "fr",
      deadlineAt: deadline(params),
      listener: {
        audio: (pcm) => audio.push(pcm.byteLength),
        words: (spoken) => words.push(...spoken),
        ended: end,
        lost: (code, reason) => {
          lost.push({ code, reason });
          end();
        },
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

  return Response.json({ audio, words, lost, ended: lost.length === 0 });
}

async function reply(params: ProbeParams, opening: boolean): Promise<Response> {
  const cascade = await connection();

  const outcome = await Effect.runPromise(
    Stream.runCollect(
      cascade.respond({
        apiKey: keyOf(params.scenario),
        settings: languageModelOf(params.provider),
        // The opening's request: no conversation yet, and no tool, as Cascade asks it.
        request: opening
          ? { instructions: "<instructions>", history: [], tools: [] }
          : {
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

/** The decision model `provider` names, at the settings it recommends, TypeSafe's at a threshold. */
const decisionModelOf = (params: ProbeParams): DecisionModelSettings =>
  params.provider === "typesafe"
    ? { ...typesafeDecisionRecommended, threshold: params.threshold }
    : params.provider === "openai"
      ? openaiDecisionRecommended
      : cerebrasDecisionRecommended;

async function observe(params: ProbeParams): Promise<Response> {
  const cascade = await connection();
  const askedAgain: unknown[] = [];

  const outcome = await Effect.runPromise(
    withObservationRetry(
      cascade.observe({
        apiKey: keyOf(params.scenario),
        settings: decisionModelOf(params),
        request: {
          instructions: "<step instructions>",
          history: [
            { role: "agent", text: "Quel est votre outil préféré ?" },
            { role: "participant", text: "Euh." },
            { role: "participant", text: "Mon marteau." },
          ],
          questions: {
            stepComplete: { kind: "boolean", description: "<complete>" },
            wantsToStop: { kind: "boolean", description: "<stop>" },
          },
        },
      }),
      (failed, waitMs) => askedAgain.push({ code: failed.code, waitMs }),
    ).pipe(
      Effect.map((answered) => ({ answered, askedAgain })),
      Effect.catchTag("DecisionModelFailed", ({ code, transient }) =>
        Effect.succeed({ failed: code, transient, askedAgain }),
      ),
    ),
  );

  return Response.json(outcome);
}

export default {
  async fetch(request) {
    const query = new URL(request.url).searchParams;
    const params: ProbeParams = {
      scenario: query.get("scenario") ?? "",
      provider: query.get("provider") ?? "",
      deadlineMs: Number(query.get("deadlineMs") ?? 5_000),
      threshold: Number(query.get("threshold") ?? 0.5),
    };

    switch (query.get("probe") ?? "") {
      case "stt":
        return await recognize(params);
      case "tts":
        return await speak(params, query.get("cancel") === "yes");
      case "llm":
        return await reply(params, query.get("opening") === "yes");
      case "observe":
        return await observe(params);
      default:
        return new Response("no such probe", { status: 400 });
    }
  },
} satisfies ExportedHandler;
