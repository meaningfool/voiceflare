// A Gemini Live Run over `ws-media-v1` on the stack's local stage, run by Alchemy's harness as
// `alchemy dev` runs it, on the stand-in at Google's edge (stack/harness.setup.ts): Lab starts the
// Run with Gemini Live's execution settings, Gemini's session opens with them, the page's media
// WebSocket reaches the Run through Lab, the agent's audio arrives as binary frames between its
// control messages, Gemini gets its tools after the opening, the agent finishes once the
// participant answered, the farewell plays, the attachment is told how the media
// ends before it closes, and Lab records the result and the model. Settings Gemini Live does not
// take are refused before any Run.
import * as Test from "@alchemy.run/test/Vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import Stack from "../alchemy.run.ts";
import {
  decodeUrls,
  harnessOptions,
  jsonBody,
  labRun,
  postJson,
  request,
  runState,
  until,
} from "./harness.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make(harnessOptions("harness-gemini"));

const deployed = beforeAll(deploy(Stack), { timeout: 180_000 });

afterAll(destroy(Stack), { timeout: 60_000 });

const urls = Effect.flatMap(deployed, decodeUrls);

/**
 * The stand-in's marker: given `finish` after its opening, it hears an answer and calls it
 * (worker/providers/geminiLive/testing).
 */
const finishMarker = "[stand-in:finish]";

const farewell = "Thank you, goodbye.";

/** Gemini Live's settings, as Lab's panel sends them, every one, none at its recommended value. */
const chosenSettings = {
  model: "gemini-4-live",
  voice: "Puck",
  endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
  silenceDurationMs: 1_200,
};

/**
 * A `ws-media-v1` Start through Lab, as the page sends it, in French, its tag as an application
 * may write it: Gemini Live matches it whatever its case.
 */
const startGeminiRun = (
  lab: string,
  durationMs = 60_000,
  choices: Readonly<{ executionSettings?: object; language?: string }> = {
    executionSettings: chosenSettings,
    language: "FR",
  },
) =>
  Effect.gen(function* () {
    const attemptId = crypto.randomUUID();

    const started = yield* postJson(`${lab}/_api/runtime/runs`, {
      attemptId,
      profile: "ws-media-v1",
      connection: { exchangeId: attemptId },
      selection: {
        conversation: { id: "provider-led", version: 1 },
        execution: { id: "gemini-live", version: 1 },
      },
      agentInput: {
        contract: "provider-led-input/v1",
        instructions: `<agent instructions> ${finishMarker}`,
        finishToolDescription: "<finish>",
        durationMs,
        farewell,
      },
      ...choices,
    });

    return { started, runId: started.headers.get("X-Lab-Run-Id") ?? "" };
  });

const Reply = Schema.Struct({
  acceptance: Schema.Literal("accepted"),
  reply: Schema.Struct({
    formats: Schema.Struct({
      input: Schema.Struct({ sampleRateHz: Schema.Number }),
      output: Schema.Struct({ sampleRateHz: Schema.Number }),
    }),
  }),
});

const Refusal = Schema.Struct({ error: Schema.String });

/** Runtime's records of a Run, each payload as JSON text. */
const Diagnostics = Schema.Struct({
  records: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.String })),
});

/** What Runtime records of the session Gemini opened: its model, voice, turns and language. */
const SessionOpened = Schema.Struct({
  model: Schema.String,
  voiceName: Schema.String,
  endOfSpeechSensitivity: Schema.String,
  silenceDurationMs: Schema.Number,
  languageCode: Schema.String,
});

/** The session Gemini opened for the Run, once Runtime recorded it. */
const sessionOpened = (runtime: string, runId: string) =>
  Effect.gen(function* () {
    const read = yield* request(`${runtime}/_runtime/controllers/${runId}/diagnostics`);
    const { records } = yield* jsonBody(Diagnostics)(read.body);
    const opened = records.find((record) => record.kind === "gemini_live.session_opened");

    return opened === undefined ? undefined : yield* jsonBody(SessionOpened)(opened.payload);
  }).pipe(Effect.orDie);

/** What the page's attachment heard: control messages as text, audio frames by their size. */
type Heard = { messages: (string | number)[]; closed: boolean };

/** Opens the page's media WebSocket through Lab, as the page does. */
const attach = (lab: string, runId: string) =>
  Effect.promise(
    () =>
      new Promise<Heard>((resolve, reject) => {
        const heard: Heard = { messages: [], closed: false };
        const socket = new WebSocket(
          `${lab.replace(/^http/u, "ws")}/_api/runtime/runs/${runId}/media`,
        );
        socket.binaryType = "arraybuffer";
        socket.addEventListener("open", () => resolve(heard));
        socket.addEventListener("error", () => reject(new Error("media attachment failed")));
        socket.addEventListener("message", (event) => {
          const data: unknown = event.data;
          heard.messages.push(
            typeof data === "string" ? data : data instanceof ArrayBuffer ? data.byteLength : -1,
          );
        });
        socket.addEventListener("close", () => {
          heard.closed = true;
        });
      }),
  );

test(
  "a Gemini Live Run on the stand-in opens Gemini's session with its settings, goes live over ws-media-v1, plays its audio, finishes with its farewell and leaves its result and model in Lab",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    const { started, runId } = yield* startGeminiRun(lab);

    expect(started.status).toBe(200);
    expect((yield* jsonBody(Reply)(started.body)).reply.formats).toEqual({
      input: { sampleRateHz: 16_000 },
      output: { sampleRateHz: 24_000 },
    });

    const heard = yield* attach(lab, runId);
    yield* postJson(`${lab}/_api/runtime/runs/${runId}/media-ready`, { runId });

    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
      "40 seconds",
    );

    const controls = heard.messages.filter((message) => typeof message === "string");

    expect(stored?.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "agent_requested_end",
    });
    expect((yield* runState(runtime, runId))?.completion?.endReason).toBe("agent_requested_end");
    // The opening, started and ended; the turn that calls `finish`, which has no audio to end; the
    // farewell, started and ended; then how the media ends.
    expect(controls.map((text) => /"type":"([^"]+)"/u.exec(text)?.[1])).toEqual([
      "output.started",
      "output.ended",
      "output.started",
      "output.started",
      "output.ended",
      "media.ending",
    ]);
    expect(controls.at(-1)).toBe(
      JSON.stringify({ type: "media.ending", strategy: "graceful_agent_completion" }),
    );
    expect(heard.messages.filter((message) => typeof message === "number").length).toBeGreaterThan(
      0,
    );
    // Gemini's session opened with the Start's settings, and Lab keeps the model, with no cap.
    expect(
      yield* until(sessionOpened(runtime, runId), (opened) => opened !== undefined, "10 seconds"),
    ).toEqual({
      model: "models/gemini-4-live",
      voiceName: "Puck",
      endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
      silenceDurationMs: 1_200,
      languageCode: "fr-FR",
    });
    expect(stored?.executionModel).toBe("gemini-4-live");
    expect(stored).not.toHaveProperty("maxOutputTokens");
  }),
  60_000,
);

test(
  "a Gemini Live Start with settings Gemini Live does not take, or without each of them, or in a language it does not support, is refused before any Run, with Runtime's code",
  Effect.gen(function* () {
    const { lab } = yield* urls;
    const { model: _model, ...withoutModel } = chosenSettings;

    for (const [choices, error] of [
      [
        { executionSettings: { ...chosenSettings, thinkingLevel: "HIGH" } },
        "invalid_execution_settings",
      ],
      [
        { executionSettings: { ...chosenSettings, silenceDurationMs: 6_000 } },
        "invalid_execution_settings",
      ],
      [{ executionSettings: withoutModel }, "invalid_execution_settings"],
      [{}, "invalid_execution_settings"],
      [{ executionSettings: chosenSettings, language: "de" }, "unsupported_language:de"],
      [{ executionSettings: chosenSettings, language: "english" }, "invalid_language"],
    ] as const) {
      const { started } = yield* startGeminiRun(lab, 60_000, { language: "en", ...choices });

      expect(started.status).toBe(400);
      expect(yield* jsonBody(Refusal)(started.body)).toEqual({ error });
    }
  }),
  30_000,
);

test(
  "a Gemini Live Start that would outlast one Gemini session is refused as its input, before any Run, with Lab's answer to input its Conversation rejects",
  Effect.gen(function* () {
    const { lab } = yield* urls;
    const { started } = yield* startGeminiRun(lab, 15 * 60_000);

    expect(started.status).toBe(400);
    // Lab asks Runtime's catalog first, and answers Runtime's `invalid_conversation_input` so.
    expect(yield* jsonBody(Refusal)(started.body)).toEqual({
      error: "The boundary schema rejected the input",
    });
  }),
  30_000,
);
