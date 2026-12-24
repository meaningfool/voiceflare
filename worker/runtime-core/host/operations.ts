/**
 * The host's operations: the Run controller's operations, as Runtime's Worker calls them over
 * its typed RPC methods (`worker/runtimeHost.ts`), with their replies, statuses and codes. Each
 * runs one Effect whose
 * only failure is `RuntimeRefused`: a declared failure refuses with its status and code; anything
 * else is logged once with its full Cause and refused as a defect, `runtime_controller_failed`.
 * The diagnostics read answers only where the entry hosts the log's reader, as the local Runtime
 * does (`hostLayer.ts`); production's refuses it `not_found`. The object's `fetch` serves only the
 * browser's media attachment, a WebSocket upgrade, which RPC cannot carry (`attach`).
 *
 * Piece: host
 * Implements: none
 * I/O: the Durable Object's RPC methods and its media upgrade.
 */
import { Cause, Effect, Option, Schema } from "effect";
import { runtimeStopEndReasons } from "../../shared/runtimeControllerCallback.ts";
import {
  RuntimeRefused,
  type RequiredStopAcknowledgement,
  type RunEventsQuery,
  type RunPresenceAnswer,
  type RunStopAnswer,
  type RunStopRequest,
} from "../../shared/contracts/runtime.ts";
import {
  decodeRuntimeConnectionExchange,
  type RuntimeConnectionExchange,
  type RuntimeConnectionResult,
} from "../../shared/contracts/runtimeConnection.ts";
import type { HostedStartRequest } from "../../shared/contracts/runtimeDelivery.ts";
import type { RuntimeStartRequest } from "../../shared/contracts/runtimeStart.ts";
import type { RunDiagnosticReader } from "./diagnosticLog.ts";
import type { DiagnosticPage } from "./diagnosticPage.ts";
import { RequestInvalid, failureReason, failureStatus, type RequestFailure } from "./errors.ts";
import type { ConnectionFailure } from "./hostedRun.ts";
import type { HostRunService, StartFailure } from "./hostRun.ts";
import type { ControllerState } from "./outward.ts";

type Answer<Value> = Effect.Effect<Value, RuntimeRefused>;

/**
 * The Run controller's RPC methods, one per operation on its Run, which Runtime's Worker calls
 * for its application (`worker/runtimeRunMethods.ts`).
 */
export type RunControllerMethods = {
  /**
   * A Start, already decoded by Runtime's Worker, with the delivery target it gave it for its one
   * bound application.
   */
  startRun: (start: HostedStartRequest) => Answer<RuntimeConnectionResult>;
  /** A repeated connection exchange, answered from the retained Start. */
  continueConnection: (
    runId: string,
    connection: RuntimeConnectionExchange,
  ) => Answer<RuntimeConnectionResult>;
  stopRun: (runId: string, stop: RunStopRequest) => Answer<RunStopAnswer>;
  reportPresence: (runId: string, mediaPresent: boolean) => Answer<RunPresenceAnswer>;
  reportMediaReady: (runId: string) => Answer<Readonly<{ ok: true }>>;
  /** The application's required stop of a start it decided failed. */
  stopFailedStart: (runId: string) => Answer<RequiredStopAcknowledgement>;
  resolveStartAcceptance: (runId: string) => Answer<"accepted" | "not_accepted">;
  /** The Run's live events as server-sent events, which the caller cancels to stop reading. */
  openRunEvents: (runId: string, query: RunEventsQuery) => Answer<ReadableStream<Uint8Array>>;
  /** The Run's state, or null before any Start or once purged; a run id names the Run it must be. */
  readState: (runId: string | null) => Answer<ControllerState | null>;
  /** One page of the Run's diagnostic log after `cursor`, where the entry hosts its reader. */
  readDiagnostics: (runId: string, cursor: string | null) => Answer<DiagnosticPage>;
};

/**
 * A Stop as `/complete` reads it: its end reason, one a Stop may name (never `participant_silent`,
 * which only the silence limit ends a Run with), and its source when it names one
 * (`browser_request` unless it does); the host maps the reason to the Stop's cause and reports the
 * source in `runtime.ending` (`hostRun.ts`).
 */
const decodeStop = Schema.decodeUnknownEffect(
  Schema.Struct({
    endReason: Schema.Literals(runtimeStopEndReasons),
    // A source counts only when it is nonempty text; any other value is ignored.
    source: Schema.optionalKey(
      Schema.NonEmptyString.pipe(Schema.catchDecoding(() => Effect.succeed(Option.none()))),
    ),
  }),
);

const decodePresence = Schema.decodeUnknownEffect(Schema.Boolean);

/** A decode, refused with the operation's code. */
function decoded<Owned, Failure>(
  decode: Effect.Effect<Owned, Failure>,
  code: string,
): Effect.Effect<Owned, RequestInvalid> {
  return Effect.mapError(decode, () => new RequestInvalid({ code }));
}

/** A declared failure's refusal: its status and code. */
const refusalOf = (failure: RequestFailure) =>
  new RuntimeRefused({ status: failureStatus(failure), error: failure.code });

/** What the host refuses a defect with, on any operation. */
const defectRefusal = () => new RuntimeRefused({ status: 500, error: "runtime_controller_failed" });

/** A defect's message, for its record: the error's own, or the value as text. */
function defectMessage(cause: Cause.Cause<unknown>): string {
  const defect = cause.reasons.find(Cause.isDieReason)?.defect;

  return defect instanceof Error ? defect.message : String(defect);
}

/**
 * One operation, answered: its value, or its refusal. An interruption is no defect: it goes on
 * to the caller.
 */
const answered = <Value>(
  operation: Effect.Effect<Value, RequestFailure | RuntimeRefused>,
): Answer<Value> =>
  operation.pipe(
    Effect.mapError((failure) =>
      failure instanceof RuntimeRefused ? failure : refusalOf(failure),
    ),
    Effect.catchCauseIf(
      (cause) => Cause.hasDies(cause),
      (cause) =>
        Effect.andThen(
          Effect.logError("The Run's host failed a request", Cause.pretty(cause)),
          Effect.fail(defectRefusal()),
        ),
    ),
  );

/** A run id as the operations read it: its text without surrounding space, never empty. */
const requiredRunId = (runId: string | undefined) => {
  const trimmed = runId?.trim() ?? "";

  return trimmed.length > 0
    ? Effect.succeed(trimmed)
    : Effect.fail(new RequestInvalid({ code: "missing_run_id" }));
};

/** The host's operations on its Run, and, where the entry hosts one, the log's reader. */
export function hostOperations(
  hostRun: HostRunService,
  reader: Option.Option<RunDiagnosticReader["Service"]>,
): RunControllerMethods {
  /**
   * A Start or a repeated exchange: `/connection`. Each failure it answers is
   * recorded as `runtime.start_failed` (`hostedRun.ts`): a refusal with the code and status it
   * answers, and a defect, logged once with its full Cause, with its message and the defect
   * answer.
   */
  const connection = (
    runId: string,
    exchangeId: string,
    outcome: Effect.Effect<RuntimeConnectionResult, StartFailure>,
    start: RuntimeStartRequest | null,
  ): Answer<RuntimeConnectionResult> => {
    const recorded = (answer: Omit<ConnectionFailure, "runId" | "exchangeId" | "start">) =>
      hostRun.connectionFailed({ runId, exchangeId, start, ...answer }).pipe(
        // The record never replaces the answer to the failed request.
        Effect.catchCause((cause) =>
          Effect.logError("The Run's host could not record a failed Start", Cause.pretty(cause)),
        ),
      );

    return outcome.pipe(
      Effect.catch((failed: StartFailure) =>
        Effect.andThen(
          recorded({
            error: failed.failure.code,
            status: failureStatus(failed.failure),
            failure: "refusal",
            acceptance: failed.acceptance,
            message: failureReason(failed.failure),
          }),
          Effect.fail(
            new RuntimeRefused({
              status: failureStatus(failed.failure),
              error: failed.failure.code,
              runId,
              exchangeId,
              acceptance: failed.acceptance,
            }),
          ),
        ),
      ),
      Effect.catchCauseIf(
        (cause) => Cause.hasDies(cause),
        (cause) =>
          Effect.gen(function* () {
            yield* Effect.logError("The Run's host failed a request", Cause.pretty(cause));
            yield* recorded({
              error: "runtime_controller_failed",
              status: 500,
              failure: "defect",
              acceptance: null,
              message: defectMessage(cause),
            });

            return yield* defectRefusal();
          }),
      ),
    );
  };

  return {
    startRun: (start) =>
      connection(start.runId, start.connection.exchangeId, hostRun.start(start), start),
    continueConnection: (runId, exchange) =>
      Effect.suspend(() => {
        let decodedExchange: RuntimeConnectionExchange;

        try {
          decodedExchange = decodeRuntimeConnectionExchange(exchange);
        } catch {
          return Effect.fail(
            refusalOf(new RequestInvalid({ code: "invalid_runtime_controller_request" })),
          );
        }

        return connection(
          runId,
          decodedExchange.exchangeId,
          hostRun.exchange(runId, decodedExchange.exchangeId),
          null,
        );
      }),
    stopRun: (runId, stop) =>
      answered(
        Effect.gen(function* () {
          const { endReason, source } = yield* decoded(decodeStop(stop), "invalid_end_reason");

          return yield* hostRun.stop(runId, endReason, source ?? null);
        }),
      ),
    reportPresence: (runId, mediaPresent) =>
      answered(
        Effect.gen(function* () {
          const present = yield* decoded(
            decodePresence(mediaPresent),
            "invalid_runtime_presence_request",
          );

          return yield* hostRun.presence(runId, present);
        }),
      ),
    reportMediaReady: (runId) =>
      answered(Effect.as(hostRun.mediaReady(runId), { ok: true as const })),
    stopFailedStart: (runId) =>
      answered(
        Effect.map(hostRun.requiredStop(runId), ({ acceptance }) => ({
          runId,
          accepted: true as const,
          acceptance,
        })),
      ),
    resolveStartAcceptance: (runId) => answered(hostRun.acceptance(runId)),
    openRunEvents: (runId, query) =>
      answered(
        Effect.gen(function* () {
          const durationMs = Number(query.durationMs?.trim() ?? "");

          if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
            return yield* new RequestInvalid({ code: "invalid_duration_ms" });
          const sessionId = query.sessionId?.trim() || null;

          return yield* hostRun.events(runId, sessionId, durationMs);
        }),
      ),
    readState: (runId) => answered(hostRun.state(runId?.trim() || null)),
    readDiagnostics: (runId, cursorText) =>
      answered(
        Effect.gen(function* () {
          // Only a local Runtime hosts the log's reader (`diagnosticLog.ts`); production's has none.
          if (Option.isNone(reader))
            return yield* new RuntimeRefused({ status: 404, error: "not_found" });
          // The log of an object being purged is its expired Run's.
          yield* hostRun.available;
          const requested = yield* requiredRunId(runId);
          const cursor = Number(cursorText ?? "0");

          if (!Number.isSafeInteger(cursor) || cursor < 0)
            return yield* new RequestInvalid({ code: "invalid_diagnostic_cursor" });
          const read = reader.value.rowsAfter(cursor);

          if (read === null)
            return yield* new RuntimeRefused({
              status: 404,
              error: "runtime_diagnostics_not_found",
            });

          return {
            runId: requested,
            records: [...read.rows],
            cursor: read.rows.at(-1)?.seq ?? cursor,
            hasMore: read.hasMore,
          } satisfies DiagnosticPage;
        }),
      ),
  };
}

/** The path a Run's media attachment arrives on, over the Runtime's binding. */
const attachmentPath = /^\/_runtime\/controllers\/([^/]+)\/attachment$/;

/**
 * The browser's media attachment upgrade, which the Run's execution accepts or refuses: the
 * object's only HTTP request. Any other answers `not_found`.
 */
export function attachment(hostRun: HostRunService, request: Request): Effect.Effect<Response> {
  const match = attachmentPath.exec(new URL(request.url).pathname);

  if (request.method !== "GET" || match?.[1] === undefined)
    return Effect.succeed(Response.json({ error: "not_found" }, { status: 404 }));
  const encoded = match[1];

  return answered(
    Effect.try({
      try: () => decodeURIComponent(encoded),
      catch: () => new RequestInvalid({ code: "invalid_runtime_controller_request" }),
    }).pipe(
      Effect.flatMap(requiredRunId),
      Effect.flatMap((requested) => hostRun.attach(requested, request)),
    ),
  ).pipe(
    Effect.catch((refused) =>
      Effect.succeed(Response.json({ error: refused.error }, { status: refused.status })),
    ),
  );
}
