// A Gemini Live Run over `ws-media-v1` on the stack's local stage, run by Alchemy's harness as
// `alchemy dev` runs it, on the stand-in at Google's edge (stack/harness.setup.ts): Lab starts the
// Run, the page's media WebSocket reaches the Run through Lab, the agent's audio arrives as binary
// frames between its control messages, the agent finishes, the farewell plays, the attachment is
// told how the media ends before it closes, and Lab records the result.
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
  runState,
  until,
} from "./harness.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make(harnessOptions("harness-gemini"));

const deployed = beforeAll(deploy(Stack), { timeout: 180_000 });

afterAll(destroy(Stack), { timeout: 60_000 });

const urls = Effect.flatMap(deployed, decodeUrls);

/** The stand-in's marker: its opening turn calls `finish` (worker/providers/geminiLive/testing). */
const finishMarker = "[stand-in:finish]";

const farewell = "Thank you, goodbye.";

/** A `ws-media-v1` Start through Lab, as the page sends it. */
const startGeminiRun = (lab: string, durationMs = 60_000) =>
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
  "a Gemini Live Run on the stand-in goes live over ws-media-v1, plays its audio, finishes with its farewell and leaves its result in Lab",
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
    // The opening and the farewell, each started, its audio and its end; then how the media ends.
    expect(controls.map((text) => /"type":"([^"]+)"/u.exec(text)?.[1])).toEqual([
      "output.started",
      "output.ended",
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
  }),
  60_000,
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
