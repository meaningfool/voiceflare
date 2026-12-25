/**
 * The host's one Run, on the execution its Start chose among those the Runtime's entry plugs in
 * (`declaration.ts`): a Start runs on the execution its selection names, whose part refuses a
 * connection profile it does not accept with `connection_profile_unavailable`, such as a
 * `ws-media-v1` Start on Realtime (`executions/realtime.ts`), so several executions may share a
 * profile; a Start naming an execution the entry does not declare runs on the first one the entry
 * declares, whose part refuses it with `conversation_selection_unavailable`; a Run
 * found in storage runs on the execution its envelope names, or its stored Start when the envelope
 * does not decode, and one neither of which decodes on the execution that stores a call before its
 * Start is decoded, which releases that call. The Run
 * itself is the same for every execution (`hostedRun.ts`). Before any Run,
 * `/state` answers none, the
 * Run's operations answer that it has not started, and a required stop or an acceptance query
 * stores a fence, so no later Start is accepted. Starts of one Run may overlap while the
 * application confirms them: they share one Run, which the object forgets only once the last of
 * them ends without creating it. The alarm returns only once the hang-ups, deliveries and alarm
 * requests in flight have settled, and those they led to (`alarm.ts`).
 *
 * An object that holds something and has nothing left to do, whatever left it there (a Run
 * delivered, blocked, expired or failed, a fence, a refused Start's record in the local log, or
 * tables of an earlier version), has everything it stored deleted once its Runtime's TTL elapsed
 * (`HostRetention`). One rule schedules it (`reconcile`), applied wherever the object may have become
 * idle, and never moves a schedule: only a fence puts one off, to its own TTL, so that it holds for
 * all of it, and only a Run's creation cancels one (`store.ts`). The alarm wakes for it, and an
 * object still in memory then starts over, as empty as its storage, its services' counts included.
 * A Start in flight puts the purge off. From the deletion's first step, and while a purge that
 * failed waits to be tried again, the object is purging: it answers no state, refuses everything
 * else as `runtime_controller_purging`, so an expired Run never answers again, and neither restores
 * nor schedules anything from the storage it deletes; a Start it refuses then is recorded in the
 * Run's log alone. When the platform refused the alarm for the next attempt too, each call the
 * object takes asks for it again, or tries the deletion itself once it is due, so that an object in
 * memory is never left purging with nothing to wake it.
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's storage, through the Run it holds, and its deletion.
 */
import { Clock, Context, Effect, Layer } from "effect";
import type { RuntimeConnectionResult } from "../../shared/contracts/runtimeConnection.ts";
import type { HostedStartRequest } from "../../shared/contracts/runtimeDelivery.ts";
import type { RuntimeStopEndReason } from "../../shared/runtimeControllerCallback.ts";
import { armPurgeRetry, purgeDueStorage, purgeRetryMs, RunAlarm } from "./alarm.ts";
import { HostExecutions, type ExecutionSelection } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { RequestConflict, RunNotStarted, Unavailable, type RequestFailure } from "./errors.ts";
import type { StartFailure } from "./execution.ts";
import {
  HostedRuns,
  type ConnectionFailure,
  type HostedRun,
  type StopAnswer,
} from "./hostedRun.ts";
import type { ControllerState } from "./outward.ts";
import { HostPlatform, HostRetention } from "./services.ts";
import { namedBy, RunStore } from "./store.ts";

export type { StartFailure } from "./execution.ts";

export type HostRunService = Readonly<{
  /** Called once, when the Durable Object wakes: a stored Run restarted. */
  restore: Effect.Effect<void>;
  /**
   * Called instead of `restore` when the object woke expired and its storage could not be deleted:
   * it is purging until the alarm deletes it, from `nextPurgeAttemptAt` on, with whether the
   * platform took the alarm for that attempt (`armed`).
   */
  keepPurging(nextPurgeAttemptAt: number, armed: boolean): void;
  /** Fails while the object is purging, when any operation but a read of the state is refused. */
  available: Effect.Effect<void, Unavailable>;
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
  ): Effect.Effect<
    Readonly<{ acceptance: "accepted" | "not_accepted" }>,
    RequestConflict | Unavailable
  >;
  acceptance(
    runId: string,
  ): Effect.Effect<"accepted" | "not_accepted", RequestConflict | Unavailable>;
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

const beingPurged = new Unavailable({ code: "runtime_controller_purging" });

/**
 * How long the purge waits for a Start in flight before the alarm looks again: longer than a Start
 * waits for its application's confirmation, which its startup expiry bounds.
 */
const purgePostponementMs = 60_000;

export class HostRun extends Context.Service<HostRun, HostRunService>()(
  "runtime-core/host/HostRun",
) {
  static readonly make = Effect.gen(function* () {
    const { ctx } = yield* HostPlatform;
    const { purgeTtlMs } = yield* HostRetention;
    const store = yield* RunStore;
    const diagnosticLog = yield* RunDiagnosticLog;
    const hostedRuns = yield* HostedRuns;
    const alarm = yield* RunAlarm;

    const hostings = yield* Effect.forEach(
      yield* HostExecutions,
      ({ selection, storesCalls, hosting }) =>
        Effect.map(hosting, (runOn) => ({ selection, storesCalls, runOn })),
    );

    let hosted: HostedRun | null = null;
    /**
     * The Run a Start opened here before any Run existed, and how many of its Starts are still in
     * progress: null once that Run was created, or once the last of those Starts ended without it.
     */
    let opening: { run: HostedRun; starts: number } | null = null;
    /** The last Run whose Start failed before creating it, which keeps that failure's record. */
    let refused: HostedRun | null = null;
    /**
     * How many Starts are in flight, `opening`'s and those that joined its Run once created, which
     * may still write their answer.
     */
    let starting = 0;
    /** The object's storage is expired and not deleted yet: nothing of it is served. */
    let purging = false;
    /** Whether a deletion of the storage is under way: nothing starts another meanwhile. */
    let deleting = false;
    /**
     * While purging, once a deletion failed: when it is tried again, and whether the platform holds
     * the alarm for that attempt; null otherwise.
     */
    let retry: Readonly<{ at: number; armed: boolean }> | null = null;

    /** Whether the object holds no active Run and no delivery due. */
    const settled = () => hosted === null || hosted.idle();

    /** Whether nothing is left to do here: settled, with no Start in flight to change that. */
    const idle = () => starting === 0 && opening === null && settled();

    /** Whether the object is left holding something, with no purge scheduled to delete it. */
    const unscheduled = () =>
      !purging && settled() && store.purgeAt() === null && store.hasUserTables();

    /**
     * Schedules the purge of an object left idle, its TTL from now, then sets the alarm at `timer`
     * or for the purge, whichever comes first. The alarm wakes to look again where none could be
     * scheduled: the storage refused it, or a Start is in flight, whose end schedules it unless the
     * object is lost first.
     */
    const reconcile = (timer: number | null) =>
      Effect.gen(function* () {
        let next = timer;

        if (purgeTtlMs !== null && unscheduled()) {
          const at = yield* Clock.currentTimeMillis;

          if (!idle()) next = Math.min(timer ?? Infinity, at + purgePostponementMs);
          else if (!(yield* store.trySchedulePurge(at + purgeTtlMs)))
            next = Math.min(timer ?? Infinity, at + purgeRetryMs);
        }

        yield* alarm.arm(next);
      });

    /**
     * As `reconcile`, where no pass sets the alarm: an object with nothing to purge, empty or still
     * at work, keeps the alarm it has, or none. A purging object reads nothing of its storage, which
     * may be going: the deletion sets the alarm itself.
     */
    const retain = Effect.suspend(() =>
      !purging && ((purgeTtlMs !== null && unscheduled()) || alarm.purgeDueAt() !== null)
        ? reconcile(hosted?.dueAt() ?? null)
        : Effect.void,
    );

    /** The object forgets its Run, and what its services knew of the storage it had. */
    const forget = () => {
      hosted = null;
      refused = null;
      store.reset();
      diagnosticLog.reset();
    };

    /**
     * A Run on the execution found, by its Start's or its stored rows' execution; when none is,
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
        : hosting.runOn(hostedRuns.on(reconcile, hosting.storesCalls));
    };

    const keepPurging = (nextPurgeAttemptAt: number, armed: boolean) => {
      purging = true;
      forget();
      alarm.postponePurge(nextPurgeAttemptAt);
      retry = { at: nextPurgeAttemptAt, armed };
    };

    /** A Run found in storage restarts; an object with none schedules the purge of what it holds. */
    const restoreStored = Effect.gen(function* () {
      const loaded = store.load();

      // No Run, but maybe a fence, a refused Start's record or an earlier version's tables.
      if (loaded.kind === "empty") return yield* retain;
      const named = namedBy(loaded);

      // A Run whose envelope and Start no longer decode is released by the execution that stores
      // a call before its Start is decoded: only that call can still name what to hang up.
      const run = yield* hostedOn(({ selection, storesCalls }) =>
        named === null ? storesCalls : selection.id === named.executionId,
      );
      hosted = run;
      yield* run.restore(loaded);
      yield* retain;
    });

    /**
     * Deletes the object's storage, its purge due at `at`. The object is purging from the
     * deletion's first step, and forgets its Run, so nothing is taken in that it would delete, and
     * nothing reads the storage while it goes. Once it is gone the object starts over, its services
     * as new; a deletion that fails waits for its next attempt. Whether the deletion was the whole
     * work: a purge the storage no longer holds due deletes nothing, and the object reads its Run
     * again from what it stores, as when it wakes.
     */
    const deleteStorage = (at: number) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          purging = true;
          deleting = true;
          retry = null;
          forget();
          const purge = yield* purgeDueStorage(ctx, at).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                deleting = false;
              }),
            ),
          );

          switch (purge.status) {
            case "retry_scheduled":
              alarm.postponePurge(purge.retryAt);
              retry = { at: purge.retryAt, armed: purge.armed };

              return true;
            case "purged":
              purging = false;
              // What was read of the storage while it went is gone with it.
              forget();
              alarm.reset();

              return true;
            case "keep":
              purging = false;
              yield* restoreStored;

              return false;
          }
        }),
      );

    /**
     * While purging with no alarm for the deletion's next attempt, the platform having refused it:
     * asks for it again, or tries the deletion once it is due. Each call the object takes runs it.
     */
    const recover = Effect.suspend(() => {
      if (retry === null || retry.armed || deleting) return Effect.void;
      const { at: retryAt } = retry;

      return Effect.flatMap(Clock.currentTimeMillis, (at) =>
        at >= retryAt
          ? Effect.asVoid(deleteStorage(at))
          : Effect.map(armPurgeRetry(ctx, retryAt), (armed) => {
              if (retry?.at === retryAt) retry = { at: retryAt, armed };
            }),
      );
    });

    /**
     * Deletes the object's storage when its purge is due, unless something is still in progress
     * here, which puts the purge off. Whether the purge was the alarm's whole work.
     */
    const purgeWhenDue = Effect.uninterruptible(
      Effect.gen(function* () {
        // The deletion under way sets the alarm itself, once it ends.
        if (deleting) return true;
        const at = yield* Clock.currentTimeMillis;

        // The alarm that fired was the next attempt's: the platform holds it no more.
        if (retry !== null) retry = { ...retry, armed: false };
        const dueAt = alarm.purgeDueAt();

        // The storage a failed deletion left behind may be gone all the same.
        if (dueAt === null && purging) {
          purging = false;
          retry = null;
          alarm.reset();
        }

        if (dueAt === null) return false;

        if (at < dueAt) {
          // Fired early, as the platform may: the next attempt's alarm is asked for again.
          if (!purging) return false;
          yield* recover;

          return true;
        }

        if (!idle()) {
          alarm.postponePurge(at + purgePostponementMs);

          return false;
        }

        return yield* deleteStorage(at);
      }),
    );

    /** Fails while the object is purging, once it tried to recover the deletion's next attempt. */
    const available = Effect.suspend(() =>
      purging
        ? Effect.andThen(
            recover,
            Effect.suspend(() => (purging ? Effect.fail(beingPurged) : Effect.void)),
          )
        : Effect.void,
    );

    /** As `available`, for a Start: whether its run id was accepted here is not known any more. */
    const acceptingStarts = Effect.mapError(available, (failure): StartFailure => ({
      failure,
      acceptance: "unresolved",
    }));

    /** Whatever the Run answers, or what the host answers before any Run or while purging. */
    const withRun = <A, E>(
      answer: (run: HostedRun) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | RunNotStarted | Unavailable> =>
      Effect.flatMap(available, (): Effect.Effect<A, E | RunNotStarted> =>
        hosted === null ? Effect.fail(notStarted) : answer(hosted),
      );

    /**
     * With no Run here the answer is final: the fence is stored at once (`hostedRun.ts`), and holds
     * for the TTL from now, whatever purge the object had scheduled before.
     */
    const fence = (runId: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        store.keepFence({ runId }, purgeTtlMs === null ? null : at + purgeTtlMs);
        yield* retain;

        return "not_accepted" as const;
      });

    /** Runs a Start, which may join the Run another opened here. */
    const startOn = (request: HostedStartRequest) =>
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
      });

    return HostRun.of({
      available,
      keepPurging,
      restore: restoreStored,
      start: (request) =>
        Effect.flatMap(acceptingStarts, () => {
          starting += 1;

          return startOn(request).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                starting -= 1;

                return retain;
              }),
            ),
          );
        }),
      exchange: (runId, exchangeId) =>
        Effect.flatMap(acceptingStarts, () =>
          hosted === null
            ? Effect.fail<StartFailure>({ failure: notStarted, acceptance: "not_accepted" })
            : hosted.exchange(runId, exchangeId),
        ),
      stop: (runId, endReason, source) => withRun((run) => run.stop(runId, endReason, source)),
      presence: (runId, mediaPresent) => withRun((run) => run.presence(runId, mediaPresent)),
      mediaReady: (runId) => withRun((run) => run.mediaReady(runId)),
      attach: (runId, request) => withRun((run) => run.attach(runId, request)),
      requiredStop: (runId) =>
        Effect.flatMap(available, () =>
          hosted === null
            ? Effect.map(fence(runId), (acceptance) => ({ acceptance }))
            : Effect.tap(hosted.requiredStop(runId), () => retain),
        ),
      acceptance: (runId) =>
        Effect.flatMap(available, () =>
          hosted === null ? fence(runId) : Effect.tap(hosted.acceptance(runId), () => retain),
        ),
      wake: alarm.wake(
        Effect.gen(function* () {
          if (yield* purgeWhenDue) return;
          yield* hosted === null ? reconcile(null) : hosted.wake;
        }),
      ),
      state: (runId) =>
        Effect.andThen(
          recover,
          Effect.suspend(() => (hosted === null ? Effect.succeed(null) : hosted.state(runId))),
        ),
      events: (runId, sessionId, durationMs) =>
        withRun((run) => run.events(runId, sessionId, durationMs)),
      // A refused Start's record may be all its object holds, where its log keeps it there; in
      // production the object stays empty, with nothing to purge. While purging the object holds
      // no Run and reads nothing of its storage: a Start it refused goes to the log alone, which is
      // told to write nothing, and nothing is stored or scheduled for it.
      connectionFailed: (failed) =>
        Effect.gen(function* () {
          const run = hosted ?? refused;

          if (run === null && purging) return yield* hostedRuns.refusedWhilePurging(failed);
          yield* run?.connectionFailed(failed) ?? Effect.void;
          yield* retain;
        }),
    });
  });

  static readonly layer = Layer.effect(HostRun, HostRun.make);
}
