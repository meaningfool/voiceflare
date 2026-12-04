/**
 * The host's one Run, on the execution its Start chose among those the Runtime's entry plugs in
 * (`declaration.ts`): a Start runs on the execution that accepts its connection profile, such as
 * Realtime's `realtime-v1` (`realtimeHost.ts`) or Cascade's `cascade-media-v1`
 * (`cascadeHost.ts`), and on Realtime when none does, which refuses it with
 * `connection_profile_unavailable`; a Run found in storage runs on the execution its stored Start
 * names. The Run itself is the same for every execution (`hostedRun.ts`). Before any Run,
 * `/state` answers none, the
 * Run's operations answer that it has not started, and a required stop or an acceptance query
 * stores package 7's fence, so no later Start is accepted. The alarm also wakes for the expiry of
 * the object's diagnostic log (`diagnosticLog.ts`), which is dropped before anything else runs.
 *
 * A Run package 7's runtime stored in the object before the switch-over (#1080) is ended on
 * waking and never resumed: its tables are dropped and its run id fenced (`store.ts`), and a
 * Realtime call it had not ended is hung up, as its Ending would have. Nothing is delivered for
 * it: the switch-over deploys only once no such Run is unfinished
 * (`docs/operations/deployment.md`).
 *
 * Piece: host
 * Implements: D14, D21
 * I/O: the Durable Object's storage, through the Run it holds.
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { Clock, Context, Effect, Layer } from "effect";
import { RealtimeDriver } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import type { RuntimeConnectionResult } from "../../shared/contracts/runtimeConnection.ts";
import type { RuntimeStartRequest } from "../../shared/contracts/runtimeStart.ts";
import type { RuntimeEndReason } from "../../shared/runtimeControllerCallback.ts";
import { hangUpCall } from "../executions/realtime/driver.ts";
import { RunAlarm } from "./alarm.ts";
import { HostExecutions, type ExecutionSelection } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { RequestConflict, RunNotStarted, type RequestFailure } from "./errors.ts";
import type { StartFailure } from "./execution.ts";
import {
  HostedRuns,
  type ConnectionFailure,
  type HostedRun,
  type StopAnswer,
} from "./hostedRun.ts";
import type { ControllerState } from "./outward.ts";
import { HostCredentials, HostPlatform } from "./services.ts";
import { RunStore } from "./store.ts";

export type { StartFailure } from "./execution.ts";

export type HostRunService = Readonly<{
  /** Called once, when the Durable Object wakes: a stored Run restarted. */
  restore: Effect.Effect<void>;
  start(request: RuntimeStartRequest): Effect.Effect<RuntimeConnectionResult, StartFailure>;
  /** A repeated connection exchange for this Run, answered from the retained Start. */
  exchange(runId: string, exchangeId: string): Effect.Effect<RuntimeConnectionResult, StartFailure>;
  stop(
    runId: string,
    endReason: RuntimeEndReason,
    source: string | null,
  ): Effect.Effect<StopAnswer, RequestFailure>;
  presence(
    runId: string,
    mediaPresent: boolean,
  ): Effect.Effect<Readonly<{ accepted: boolean; state: ControllerState | null }>, RequestFailure>;
  mediaReady(runId: string): Effect.Effect<void, RequestFailure>;
  /** The browser's media attachment, which the Run's execution accepts or refuses. */
  attach(runId: string, request: Request): Effect.Effect<Response, RequestFailure>;
  /** The Product's required stop, acknowledged as package 7 acknowledges it. */
  requiredStop(
    runId: string,
  ): Effect.Effect<Readonly<{ acceptance: "accepted" | "not_accepted" }>, RequestConflict>;
  acceptance(runId: string): Effect.Effect<"accepted" | "not_accepted", RequestConflict>;
  /** The alarm: whatever fell due, and the delivery attempts it started. */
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

export class HostRun extends Context.Service<HostRun, HostRunService>()("interview/host/HostRun") {
  static readonly make = Effect.gen(function* () {
    const { ctx } = yield* HostPlatform;
    const store = yield* RunStore;
    const credentials = yield* HostCredentials;
    const hostedRuns = yield* HostedRuns;
    const driver = yield* RealtimeDriver;
    const alarm = yield* RunAlarm;
    const diagnosticLog = yield* RunDiagnosticLog;

    const hostings = yield* Effect.forEach(yield* HostExecutions, ({ selection, hosting }) =>
      Effect.map(hosting, (runOn) => ({ selection, runOn })),
    );

    const fallback = hostings.find(({ selection }) => selection.id === "realtime") ?? hostings[0];

    /** Ends a Run package 7 stored here: never resumed, and its Realtime call hung up. */
    const retirePackage7 = Effect.gen(function* () {
      const retired = store.retirePackage7();

      if (retired === null) return;
      yield* Effect.logWarning("Ended a Run package 7 stored before the switch-over", retired);
      const { sessionId, phase } = retired;
      const unfinished = phase !== "ended" && phase !== "failed";

      if (sessionId === null || !sessionId.startsWith("rtc_") || !unfinished) return;

      if (credentials.openAiKey === null) return;

      const hangUp = hangUpCall({
        apiKey: credentials.openAiKey,
        callId: sessionId,
        timeoutMs: credentials.hangupTimeoutMs,
      }).pipe(Effect.provideService(RealtimeDriver, driver));

      // The hang-up runs past the entry that woke the object, which waits for it.
      let hungUp = () => {};

      ctx.waitUntil(new Promise<void>((resolve) => (hungUp = resolve)));
      yield* Effect.forkDetach(hangUp.pipe(Effect.ensuring(Effect.sync(() => hungUp()))));
    });

    /**
     * A Run on the execution found, by its Start's profile or its stored Start's execution; when
     * none is, on Realtime, or the first execution where Realtime is not plugged in, whose part
     * refuses a Start it does not accept.
     */
    const hostedOn = (found: (selection: ExecutionSelection) => boolean) => {
      const hosting = hostings.find(({ selection }) => found(selection)) ?? fallback;

      return hosting === undefined
        ? Effect.die("a Runtime plugs at least one execution into its host")
        : hosting.runOn(hostedRuns.on);
    };

    let hosted: HostedRun | null = null;
    /** The last Run whose Start failed before creating it, which keeps that failure's record. */
    let refused: HostedRun | null = null;

    /** Whatever the Run answers, or what package 7 answers before any Run. */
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
        yield* retirePackage7;
        const loaded = store.load();

        if (loaded.kind === "empty") return;
        // Only Realtime stores a call before its Start is decoded, so a Run whose Start no
        // longer decodes is released as Realtime would release it.
        const stored = loaded.start?.selection.execution.id ?? "realtime";
        const run = yield* hostedOn(({ id }) => id === stored);
        hosted = run;
        yield* run.restore(loaded);
      }),
      start: (request) =>
        Effect.gen(function* () {
          if (hosted !== null) return yield* hosted.start(request);

          const run = yield* hostedOn(({ connections }) =>
            connections.some(({ profile }) => profile === request.profile),
          );

          hosted = run;

          // A Start refused before its Run was created leaves room for another, and keeps the
          // record of why it failed.
          return yield* run.start(request).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (hosted === run && !run.started()) {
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
      // The alarm may be due for the diagnostic log's expiry, which comes first; with no Run, the
      // alarm is set again for whatever the log still needs.
      wake: Effect.gen(function* () {
        diagnosticLog.expire(yield* Clock.currentTimeMillis);

        if (hosted === null) return yield* alarm.arm(null);

        return yield* hosted.wake;
      }),
      state: (runId) => (hosted === null ? Effect.succeed(null) : hosted.state(runId)),
      events: (runId, sessionId, durationMs) =>
        withRun((run) => run.events(runId, sessionId, durationMs)),
      connectionFailed: (failed) =>
        Effect.suspend(() => (hosted ?? refused)?.connectionFailed(failed) ?? Effect.void),
    });
  });

  static readonly layer = Layer.effect(HostRun, HostRun.make);
}
