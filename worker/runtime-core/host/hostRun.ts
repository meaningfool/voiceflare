/**
 * The host's one Run, on the execution its Start chose among those the Runtime's entry plugs in
 * (`declaration.ts`): a Start runs on the execution its selection names, whose part refuses a
 * connection profile it does not accept with `connection_profile_unavailable`, such as a
 * `ws-media-v1` Start on Realtime (`executions/realtime.ts`), so several executions may share a
 * profile; a Start naming an execution the entry does not declare runs on the first one the entry
 * declares, whose part refuses it with `conversation_selection_unavailable`; a Run
 * found in storage runs on the execution its stored Start names, and one whose Start no longer
 * decodes on the execution that stores a call before its Start is decoded, which releases that
 * call. The Run
 * itself is the same for every execution (`hostedRun.ts`). Before any Run,
 * `/state` answers none, the
 * Run's operations answer that it has not started, and a required stop or an acceptance query
 * stores a fence, so no later Start is accepted. Starts of one Run may overlap while the
 * application confirms them: they share one Run, which the object forgets only once the last of
 * them ends without creating it. The alarm also wakes for the expiry of
 * the object's diagnostic log (`diagnosticLog.ts`), which is dropped before anything else runs.
 * The alarm returns only once the hang-ups, deliveries and alarm requests in flight have settled,
 * and those they led to (`alarm.ts`).
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's storage, through the Run it holds.
 */
import { Context, Effect, Layer } from "effect";
import type { RuntimeConnectionResult } from "../../shared/contracts/runtimeConnection.ts";
import type { HostedStartRequest } from "../../shared/contracts/runtimeDelivery.ts";
import type { RuntimeStopEndReason } from "../../shared/runtimeControllerCallback.ts";
import { RunAlarm } from "./alarm.ts";
import { HostExecutions, type ExecutionSelection } from "./declaration.ts";
import { RequestConflict, RunNotStarted, type RequestFailure } from "./errors.ts";
import type { StartFailure } from "./execution.ts";
import {
  HostedRuns,
  type ConnectionFailure,
  type HostedRun,
  type StopAnswer,
} from "./hostedRun.ts";
import type { ControllerState } from "./outward.ts";
import { RunStore } from "./store.ts";

export type { StartFailure } from "./execution.ts";

export type HostRunService = Readonly<{
  /** Called once, when the Durable Object wakes: a stored Run restarted. */
  restore: Effect.Effect<void>;
  start(request: HostedStartRequest): Effect.Effect<RuntimeConnectionResult, StartFailure>;
  /** A repeated connection exchange for this Run, answered from the retained Start. */
  exchange(runId: string, exchangeId: string): Effect.Effect<RuntimeConnectionResult, StartFailure>;
  stop(
    runId: string,
    endReason: RuntimeStopEndReason,
    source: string | null,
  ): Effect.Effect<StopAnswer, RequestFailure>;
  presence(
    runId: string,
    mediaPresent: boolean,
  ): Effect.Effect<Readonly<{ accepted: boolean; state: ControllerState | null }>, RequestFailure>;
  mediaReady(runId: string): Effect.Effect<void, RequestFailure>;
  /** The browser's media attachment, which the Run's execution accepts or refuses. */
  attach(runId: string, request: Request): Effect.Effect<Response, RequestFailure>;
  /** An application's required stop, acknowledged with the Run's acceptance. */
  requiredStop(
    runId: string,
  ): Effect.Effect<Readonly<{ acceptance: "accepted" | "not_accepted" }>, RequestConflict>;
  acceptance(runId: string): Effect.Effect<"accepted" | "not_accepted", RequestConflict>;
  /** The alarm: whatever fell due, and the hang-ups, deliveries and alarm requests in flight. */
  wake: Effect.Effect<void>;
  state(runId: string | null): Effect.Effect<ControllerState | null, RequestFailure>;
  /** The Run's live events as server-sent events, which the reader cancels to stop reading. */
  events(
    runId: string,
    sessionId: string | null,
    durationMs: number,
  ): Effect.Effect<ReadableStream<Uint8Array>, RequestFailure>;
  /** A failure a connection answered, recorded as `runtime.start_failed` (`hostedRun.ts`). */
  connectionFailed(failed: ConnectionFailure): Effect.Effect<void>;
}>;

const notStarted = new RunNotStarted({ code: "runtime_controller_not_started" });

export class HostRun extends Context.Service<HostRun, HostRunService>()(
  "runtime-core/host/HostRun",
) {
  static readonly make = Effect.gen(function* () {
    const store = yield* RunStore;
    const hostedRuns = yield* HostedRuns;
    const alarm = yield* RunAlarm;

    const hostings = yield* Effect.forEach(
      yield* HostExecutions,
      ({ selection, storesCalls, hosting }) =>
        Effect.map(hosting, (runOn) => ({ selection, storesCalls, runOn })),
    );

    /**
     * A Run on the execution found, by its Start's or its stored Start's execution; when none is,
     * on the first execution the Runtime's entry declares, whose part refuses a Start it does not
     * accept.
     */
    const hostedOn = (
      found: (
        execution: Readonly<{ selection: ExecutionSelection; storesCalls: boolean }>,
      ) => boolean,
    ) => {
      const hosting = hostings.find(found) ?? hostings[0];

      return hosting === undefined
        ? Effect.die("a Runtime plugs at least one execution into its host")
        : hosting.runOn(hostedRuns.on);
    };

    let hosted: HostedRun | null = null;
    /**
     * The Run a Start opened here before any Run existed, and how many of its Starts are still in
     * progress: null once that Run was created, or once the last of those Starts ended without it.
     */
    let opening: { run: HostedRun; starts: number } | null = null;
    /** The last Run whose Start failed before creating it, which keeps that failure's record. */
    let refused: HostedRun | null = null;

    /** Whatever the Run answers, or what the host answers before any Run. */
    const withRun = <A, E>(
      answer: (run: HostedRun) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | RunNotStarted> =>
      hosted === null ? Effect.fail(notStarted) : answer(hosted);

    /** With no Run here the answer is final: the fence is stored at once (`hostedRun.ts`). */
    const fence = (runId: string) =>
      Effect.sync(() => {
        store.keepFence({ runId });

        return "not_accepted" as const;
      });

    return HostRun.of({
      restore: Effect.gen(function* () {
        const loaded = store.load();

        if (loaded.kind === "empty") return;
        const stored = loaded.start?.selection.execution.id;

        // A Run whose Start no longer decodes is released by the execution that stores a call
        // before its Start is decoded: only that call can still name what to hang up.
        const run = yield* hostedOn(({ selection, storesCalls }) =>
          stored === undefined ? storesCalls : selection.id === stored,
        );
        hosted = run;
        yield* run.restore(loaded);
      }),
      start: (request) =>
        Effect.gen(function* () {
          if (hosted === null) {
            const run = yield* hostedOn(
              ({ selection }) => selection.id === request.selection.execution.id,
            );

            // Another Start may have opened a Run meanwhile: this one joins it.
            if (hosted === null) {
              hosted = run;
              opening = { run, starts: 0 };
            }
          }
          const run = hosted;

          if (opening?.run !== run) return yield* run.start(request);
          const starts = opening;
          starts.starts += 1;

          // Starts of one Run may overlap while the application confirms them: only the last of
          // them to end, with no Run created, leaves room for another Start, and keeps the record
          // of why it failed. One that created the Run ends the opening for every other.
          return yield* run.start(request).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                starts.starts -= 1;

                if (opening !== starts) return;

                if (run.started()) opening = null;
                else if (starts.starts === 0) {
                  opening = null;
                  hosted = null;
                  refused = run;
                }
              }),
            ),
          );
        }),
      exchange: (runId, exchangeId) =>
        hosted === null
          ? Effect.fail<StartFailure>({ failure: notStarted, acceptance: "not_accepted" })
          : hosted.exchange(runId, exchangeId),
      stop: (runId, endReason, source) => withRun((run) => run.stop(runId, endReason, source)),
      presence: (runId, mediaPresent) => withRun((run) => run.presence(runId, mediaPresent)),
      mediaReady: (runId) => withRun((run) => run.mediaReady(runId)),
      attach: (runId, request) => withRun((run) => run.attach(runId, request)),
      requiredStop: (runId) =>
        hosted === null
          ? Effect.map(fence(runId), (acceptance) => ({ acceptance }))
          : hosted.requiredStop(runId),
      acceptance: (runId) => (hosted === null ? fence(runId) : hosted.acceptance(runId)),
      // With no Run, the alarm is set again for whatever the diagnostic log still needs.
      wake: alarm.wake(Effect.suspend(() => (hosted === null ? alarm.arm(null) : hosted.wake))),
      state: (runId) => (hosted === null ? Effect.succeed(null) : hosted.state(runId)),
      events: (runId, sessionId, durationMs) =>
        withRun((run) => run.events(runId, sessionId, durationMs)),
      connectionFailed: (failed) =>
        Effect.suspend(() => (hosted ?? refused)?.connectionFailed(failed) ?? Effect.void),
    });
  });

  static readonly layer = Layer.effect(HostRun, HostRun.make);
}
