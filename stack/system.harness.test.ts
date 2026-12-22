// The harness's shared stage, which runs the stack as `alchemy dev` runs it
// (stack/harness.globalSetup.ts): Lab reaches Runtime over its binding, Lab reads Runtime's
// catalog, ordered steps on Cascade among it, with every key held on the stand-ins' placeholders,
// Lab's prompts load, a Run started through Lab goes live, stops and leaves its result in Lab, and
// Lab's startup deadline fails a Start that never goes live.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readdirSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import { conversationCatalogSchema } from "../worker/shared/contracts/conversationSelection.ts";
import { harnessStartupBudgetMs } from "./harnessStartupBudget.ts";
import {
  goLive,
  sharedStageUrls,
  test,
  jsonBody,
  labRun,
  postJson,
  request,
  runState,
  sdpOfferLateSideConnection,
  startLabRun,
  until,
} from "./harness.ts";

const urls = sharedStageUrls;

const Health = Schema.Struct({ service: Schema.String });
const Refusal = Schema.Struct({ error: Schema.String });
const Prompts = Schema.Array(Schema.Struct({ fileName: Schema.String, content: Schema.String }));

/** Lab's content folder's prompts. */
const promptFolder = "src/apps/lab/content/prompts";

test(
  "Lab reaches Runtime over its binding",
  Effect.gen(function* () {
    const { lab } = yield* urls;
    const fromLab = yield* request(`${lab}/_api/runtime/health`);

    expect([fromLab.status, yield* jsonBody(Health)(fromLab.body)]).toEqual([
      200,
      { service: "runtime" },
    ]);
  }),
);

test(
  "Lab reads Runtime's catalog with every provider's key held, on the placeholders the stand-ins' stage binds",
  Effect.gen(function* () {
    const { lab } = yield* urls;
    const listed = yield* request(`${lab}/_api/conversation-selections`);
    const { selections } = yield* jsonBody(conversationCatalogSchema)(listed.body);

    // No combination runs on any exception: each is listed by the keys Runtime holds, as on its
    // providers, and the harness's stage binds a placeholder for each (stack/environment.ts).
    // Ordered steps runs on Cascade alone, which offers it a fourth part, its decision model.
    expect(
      selections.map(({ id, parts }) => [
        id,
        parts.map(({ part, providers }) => [
          part,
          providers.map(({ provider, held }) => [provider, held]),
        ]),
      ]),
    ).toEqual([
      ["provider-led-realtime", [["model", [["openai", true]]]]],
      ["provider-led-gemini-live", [["model", [["google", true]]]]],
      [
        "provider-led-cascade",
        [
          [
            "speechInput",
            [
              ["soniox", true],
              ["gradium", true],
            ],
          ],
          [
            "languageModel",
            [
              ["cerebras", true],
              ["openai", true],
            ],
          ],
          [
            "speechOutput",
            [
              ["soniox", true],
              ["gradium", true],
            ],
          ],
        ],
      ],
      [
        "ordered-steps-cascade",
        [
          [
            "speechInput",
            [
              ["soniox", true],
              ["gradium", true],
            ],
          ],
          [
            "languageModel",
            [
              ["cerebras", true],
              ["openai", true],
            ],
          ],
          [
            "decisionModel",
            [
              ["cerebras", true],
              ["openai", true],
              ["typesafe", true],
            ],
          ],
          [
            "speechOutput",
            [
              ["soniox", true],
              ["gradium", true],
            ],
          ],
        ],
      ],
    ]);
  }),
);

test(
  "Lab's prompt library holds its .md prompts as written",
  Effect.gen(function* () {
    const { lab } = yield* urls;
    const library = yield* request(`${lab}/_api/prompts`);
    const prompts = yield* jsonBody(Prompts)(library.body);

    expect(prompts.map((prompt) => prompt.fileName).toSorted()).toEqual(
      readdirSync(promptFolder)
        .filter((name) => name.endsWith(".md"))
        .toSorted(),
    );

    for (const prompt of prompts)
      expect(prompt.content).toBe(readFileSync(`${promptFolder}/${prompt.fileName}`, "utf8"));
  }),
);

test(
  "a Realtime Run on the stand-in started through Lab goes live, stops, and Lab records its result",
  Effect.gen(function* () {
    const deployedUrls = yield* urls;
    const run = yield* goLive(deployedUrls);

    expect(run.started.status).toBe(200);
    expect(run.phase).toBe("live");

    const stopped = yield* postJson(`${deployedUrls.lab}/_api/runtime/runs/${run.runId}/complete`, {
      endReason: "participant_stopped",
    });

    const stored = yield* until(
      labRun(deployedUrls.lab, run.runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
    );

    expect(stopped.status).toBe(202);
    expect(stored?.endReason).toBe("participant_stopped");
    expect(stored?.terminalResult).toMatchObject({
      outcome: "completed",
      reason: "participant_stopped",
    });
  }),
  60_000,
);

const Startup = Schema.Struct({
  disposition: Schema.String,
  reason: Schema.NullOr(Schema.String),
  stopRequired: Schema.Boolean,
});

test(
  "a Lab Start that Runtime refuses after Lab sent it is stopped by its startup deadline, and Lab records it failed_to_start",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    // A malformed offer, which Runtime reads only once Lab sent the Start.
    const { started, runId } = yield* startLabRun(lab, { sdp: "not a session description" });

    // Lab's startup deadline sends the required stop over Runtime's RPC method, from its
    // settlement callback; Runtime never accepted the Run, so Lab records the failed start itself.
    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
    );

    expect(started.status).toBe(400);
    expect(yield* jsonBody(Refusal)(started.body)).toEqual({ error: "invalid_sdp_offer" });
    expect(stored?.terminalResult).toMatchObject({ outcome: "failed_to_start" });
    expect(yield* runState(runtime, runId)).toBeUndefined();
  }),
  60_000,
);

/** Runtime's records of a Run's passes: the event each pass handled and the phase it left. */
const Diagnostics = Schema.Struct({
  records: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.String })),
});

const Pass = Schema.Struct({ event: Schema.NullOr(Schema.String), phase: Schema.String });

/** The event of the pass that ended the Run's start, from Runtime's diagnostics. */
const startEndedBy = (runtime: string, runId: string) =>
  Effect.gen(function* () {
    const read = yield* request(`${runtime}/_runtime/controllers/${runId}/diagnostics`);
    const { records } = yield* jsonBody(Diagnostics)(read.body);

    for (const record of records) {
      if (record.kind !== "run.pass") continue;
      const pass = yield* jsonBody(Pass)(record.payload);

      if (pass.phase !== "starting") return pass.event;
    }

    return undefined;
  });

test(
  "a Lab Run that never goes live fails at its startup deadline, whose required stop ends it in Runtime",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    // Runtime accepts the Start; OpenAI opens the call's side connection late and no media is
    // ready, so the Run stays starting. Runtime's own deadline then falls seconds after Lab's.
    const { started, runId } = yield* startLabRun(lab, { sdp: sdpOfferLateSideConnection });

    expect(started.status).toBe(200);
    expect((yield* runState(runtime, runId))?.phase).toBe("starting");

    // The deadline is a callback at the Start's expiry, the harness stage's startup budget after
    // Lab allocated the Run: it fails the start and sends the required stop, which ends the Run in
    // Runtime.
    const ended = yield* until(
      runState(runtime, runId),
      (state) => state?.completion !== undefined,
      harnessStartupBudgetMs + 10_000,
    );

    const startup = yield* request(`${lab}/_api/runtime/runs/${runId}/startup`);

    // Runtime, which accepted the Run, delivers its terminal result to Lab, which stores it in its
    // database: a Run that never went live failed to start.
    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
    );

    expect(yield* jsonBody(Startup)(startup.body)).toEqual({
      disposition: "failed",
      reason: "deadline_expired",
      stopRequired: true,
    });
    expect(ended?.completion?.endReason).toBe("runtime_failed");
    expect(yield* startEndedBy(runtime, runId)).toBe("stop");
    expect(stored?.terminalResult).toEqual({ outcome: "failed_to_start" });
  }),
  30_000,
);
