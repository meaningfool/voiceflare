// The stack's local stage, run by Alchemy's harness as `alchemy dev` runs it: Lab reaches Runtime
// over its binding, Lab's prompts load, a Run started through Lab goes live, stops and leaves its
// result in Lab, and Lab's startup deadline fails a Start that never goes live.
import * as Test from "@alchemy.run/test/Vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readdirSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import Stack from "../alchemy.run.ts";
import {
  decodeUrls,
  goLive,
  harnessOptions,
  jsonBody,
  labRun,
  postJson,
  request,
  runState,
  startLabRun,
  until,
} from "./harness.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make(harnessOptions("harness-system"));

const deployed = beforeAll(deploy(Stack), { timeout: 180_000 });

afterAll(destroy(Stack), { timeout: 60_000 });

const urls = Effect.flatMap(deployed, decodeUrls);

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
  "a Run on the Cascade stand-ins started through Lab goes live, stops, and Lab records its result",
  Effect.scoped(
    Effect.gen(function* () {
      const deployedUrls = yield* urls;
      const run = yield* goLive(deployedUrls);

      expect(run.started.status).toBe(200);
      expect(run.mediaOpened).toBe(true);
      expect(run.phase).toBe("live");

      const stopped = yield* postJson(
        `${deployedUrls.lab}/_api/runtime/runs/${run.runId}/complete`,
        { endReason: "participant_stopped" },
      );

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
  ),
  60_000,
);

const Startup = Schema.Struct({ disposition: Schema.String, reason: Schema.NullOr(Schema.String) });

test(
  "a Lab Start that Runtime refuses after Lab sent it is stopped by its startup deadline, and Lab records it failed_to_start",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    // An input Cascade's media connection refuses, which Runtime reads only once Lab sent the Start.
    const { started, runId } = yield* startLabRun(lab, { unexpected: true });

    // Lab's startup deadline sends the required stop over Runtime's RPC method, from its
    // settlement callback; Runtime never accepted the Run, so Lab records the failed start itself.
    const stored = yield* until(
      labRun(lab, runId),
      (labRecord) => labRecord?.terminalResult !== undefined,
    );

    expect(started.status).toBe(400);
    expect(yield* jsonBody(Refusal)(started.body)).toEqual({
      error: "invalid_cascade_media_connection",
    });
    expect(stored?.terminalResult).toMatchObject({ outcome: "failed_to_start" });
    expect(yield* runState(runtime, runId)).toBeUndefined();
  }),
  60_000,
);

test(
  "a Lab Run that never goes live fails at its startup deadline, whose required stop ends it in Runtime",
  Effect.gen(function* () {
    const { lab, runtime } = yield* urls;
    // Runtime accepts the Start; with no media attached, the Run never goes live.
    const { started, runId } = yield* startLabRun(lab);

    expect(started.status).toBe(200);
    expect((yield* runState(runtime, runId))?.phase).not.toBe("live");

    // The deadline is a callback at the Start's expiry, 30 s after Lab allocated the Run: it
    // fails the start and stops the Run, which then ends in Runtime.
    const ended = yield* until(
      runState(runtime, runId),
      (state) => state?.completion !== undefined,
      "60 seconds",
    );

    const startup = yield* request(`${lab}/_api/runtime/runs/${runId}/startup`);

    expect(ended?.completion?.endReason).toBe("runtime_failed");
    expect(yield* jsonBody(Startup)(startup.body)).toEqual({
      disposition: "failed",
      reason: "deadline_expired",
    });
  }),
  90_000,
);
