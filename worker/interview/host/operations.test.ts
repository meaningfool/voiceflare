import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type * as Schema from "effect/Schema";
import { RuntimeRefused } from "../../shared/contracts/runtime.ts";
import type { HostRunService } from "./hostRun.ts";
import { attachment, hostOperations } from "./operations.ts";

const unused = () => Effect.die(new Error("not reached by these calls"));

/** A Run that records each operation the host asks of it and answers as a live Run would. */
function standInRun(asked: unknown[]): HostRunService {
  return {
    restore: Effect.void,
    start: unused,
    exchange: unused,
    stop: (runId, endReason, source) =>
      Effect.sync(() => {
        asked.push(["stop", runId, endReason, source]);

        return { accepted: true, ending: true, idempotent: false, conflict: false, state: null };
      }),
    presence: (runId, mediaPresent) =>
      Effect.sync(() => {
        asked.push(["presence", runId, mediaPresent]);

        return { accepted: true, state: null };
      }),
    mediaReady: (runId) => Effect.sync(() => void asked.push(["mediaReady", runId])),
    attach: (runId) =>
      Effect.sync(() => {
        asked.push(["attach", runId]);

        return new Response(null, { status: 204 });
      }),
    requiredStop: unused,
    acceptance: unused,
    wake: Effect.void,
    state: unused,
    events: unused,
    connectionFailed: () => Effect.void,
  };
}

/** One operation of the host over a stand-in Run: its answer or refusal, and what the Run was asked. */
function operate<Value>(
  call: (operations: ReturnType<typeof hostOperations>) => Effect.Effect<Value, RuntimeRefused>,
) {
  const asked: unknown[] = [];
  const operations = hostOperations(standInRun(asked), Option.none());

  return call(operations).pipe(
    Effect.map((answered) => ({ answered })),
    Effect.catch((refused) => Effect.succeed({ refused: { ...refused } })),
    Effect.map((outcome) => ({ ...outcome, asked })),
  );
}

type Operations = ReturnType<typeof hostOperations>;

/**
 * The operations a test sends a value their types refuse to, as a caller across RPC could: the
 * host decodes each where it acts on it. Its methods take the operations' own as they are.
 */
type AsSent = {
  stopRun(runId: string, stop: unknown): ReturnType<Operations["stopRun"]>;
  reportPresence(runId: string, mediaPresent: unknown): ReturnType<Operations["reportPresence"]>;
};

const asSent = (operations: AsSent) => operations;

describe("D12 · the host's operations decode package 7's requests", () => {
  it.effect("D12 · a media report reaches the Run and is answered ok", () =>
    Effect.gen(function* () {
      expect(yield* operate((host) => host.reportMediaReady("run-1"))).toEqual({
        answered: { ok: true },
        asked: [["mediaReady", "run-1"]],
      });
    }),
  );

  it.effect(
    "D12 · a Stop names one of package 7's end reasons, and its source only when it is nonempty text",
    () =>
      Effect.gen(function* () {
        const stop = (fields: Schema.Json) =>
          operate((host) => asSent(host).stopRun("run-1", fields));

        expect(
          (yield* stop({ endReason: "participant_stopped", source: "lab_page" })).asked,
        ).toEqual([["stop", "run-1", "participant_stopped", "lab_page"]]);

        expect((yield* stop({ endReason: "timebox_reached" })).asked).toEqual([
          ["stop", "run-1", "timebox_reached", null],
        ]);

        for (const source of ["", 7, null, { kind: "lab" }])
          expect((yield* stop({ endReason: "timebox_reached", source })).asked).toEqual([
            ["stop", "run-1", "timebox_reached", null],
          ]);

        for (const fields of [{}, { endReason: "participant_left" }, { endReason: 3 }])
          expect(yield* stop(fields)).toEqual({
            refused: { ...new RuntimeRefused({ status: 400, error: "invalid_end_reason" }) },
            asked: [],
          });
      }),
  );

  it.effect(
    "D20 · a presence report says whether the browser's media is present, as a boolean",
    () =>
      Effect.gen(function* () {
        expect(yield* operate((host) => host.reportPresence("run-1", false))).toMatchObject({
          asked: [["presence", "run-1", false]],
        });

        for (const mediaPresent of [undefined, "true", 1])
          expect(
            yield* operate((host) => asSent(host).reportPresence("run-1", mediaPresent)),
          ).toEqual({
            refused: {
              ...new RuntimeRefused({ status: 400, error: "invalid_runtime_presence_request" }),
            },
            asked: [],
          });
      }),
  );

  it.effect(
    "D12 · an operation its Run failed with a defect is refused as runtime_controller_failed",
    () =>
      Effect.gen(function* () {
        expect(yield* operate((host) => host.resolveStartAcceptance("run-1"))).toEqual({
          refused: { ...new RuntimeRefused({ status: 500, error: "runtime_controller_failed" }) },
          asked: [],
        });
      }),
  );

  it.effect(
    "D12 · the media attachment is served for the Run its path names, without surrounding space, and nothing else",
    () =>
      Effect.gen(function* () {
        const asked: unknown[] = [];

        const attach = (path: string, method = "GET") =>
          attachment(standInRun(asked), new Request(`https://host.test${path}`, { method }));

        /** A response's status and its JSON body. */
        const answered = (response: Response) =>
          Effect.promise(async () => [response.status, await response.json()]);

        expect((yield* attach("/_runtime/controllers/%20run-1%20/attachment")).status).toBe(204);
        expect(asked).toEqual([["attach", "run-1"]]);

        const blank = yield* attach("/_runtime/controllers/%20/attachment");
        const elsewhere = yield* attach("/_runtime/controllers/run-1/complete", "POST");

        expect(yield* answered(blank)).toEqual([400, { error: "missing_run_id" }]);
        expect(yield* answered(elsewhere)).toEqual([404, { error: "not_found" }]);
        expect(asked).toHaveLength(1);
      }),
  );
});
