// Lab's Runtime routes under `/_api/runtime` (#1328, #1376): each endpoint of the API's `runtime`
// group answers the page with the same statuses and bodies as before, and reaches Runtime over its
// RPC methods for its application (worker/shared/contracts/runtime.ts), as any application does.
// The API decodes each body (worker/lab/labRequests.ts). Runtime's answers, its refusals included,
// are relayed as Runtime gave them; a Run's media WebSocket stays an HTTP upgrade, forwarded over
// the binding.
import { Cause, Clock, Data, Exit, Option, Result, Schema } from "effect";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  decodeConversationInputRefusal,
  isMissingCredentialsRefusal,
  type ConversationInputCheck,
  type ConversationSelection,
} from "../../shared/contracts/conversationSelection.ts";
import { applicationStartupBudgetMs as labStartupBudgetMs } from "../../shared/contracts/runtimeLifecyclePolicy.ts";
import type { LabRouteRefused, LabRunStart, LabRunStop } from "../../shared/contracts/labApi.ts";
import type {
  RuntimeConnectionExchange,
  RuntimeConnectionResult,
} from "../../shared/contracts/runtimeConnection.ts";
import { safeString } from "../../shared/http.ts";
import { consoleLog } from "../../shared/structuredLog.ts";
import {
  createLabRun,
  labRunExists,
  recordLabRunSettings,
  recordLabRunSetupFailureEnd,
  type PromptProvenance,
} from "../persistence/labD1.ts";
import { readDiagnosticsEnvironment } from "../../shared/persistence/runDiagnosticsD1.ts";
import {
  isRuntimeEndReason,
  type RuntimeStopEndReason,
} from "../../shared/runtimeControllerCallback.ts";
import {
  parseRuntimeStartRequest,
  type RuntimeDiagnosticsContext,
  type RuntimeStartRequest,
} from "../../shared/contracts/runtimeStart.ts";
import {
  runStopStatus,
  type RuntimeBinding,
  type RunEventsQuery,
  type RunStopRequest,
} from "../../shared/contracts/runtime.ts";
import { LabStartupDeadlineUnavailable, type LabEnvironmentCapabilities } from "../types.ts";
import { completeEmptyRuntimeUsage } from "../../shared/contracts/runtimeTerminalResult.ts";
import { persistLabTerminalResult } from "../persistence/labTerminalResults.ts";
import {
  decideLabStartup,
  recordLabRuntimeDispatchIntent,
  resolveOverdueLabStartup,
  toLabStartupDisposition,
} from "../persistence/labStartup.ts";
import {
  callLabRuntime,
  type LabRuntimeAnswer,
  type LabRuntimeRefusal,
  type LabRuntimeUnanswered,
} from "../labRuntimeClient.ts";
import {
  labCorsHeaders,
  labJson,
  labRunHeaders,
  labStatements,
  refused,
  webRequest,
  withLabRun,
  type LabRunIdentity,
  type LabStatementsRunner,
} from "../labAnswers.ts";

type JsonRecord = Readonly<Record<string, unknown>>;

type Mutable<Value> = { -readonly [Field in keyof Value]: Value[Field] };

/** A refusal's body as Runtime answers it, which Lab relays to the page. */
type RefusalBody = {
  error: string;
  message?: string;
  acceptance?: LabRuntimeRefusal["acceptance"];
  runId?: string;
  exchangeId?: string;
};

type RawInstructionsRuntimeStartCandidate = {
  runId: string;
  createdAt: number;
  startupExpiresAt: number;
  profile: string;
  connection: RuntimeConnectionExchange;
  selection: ConversationSelection;
  execution: RuntimeStartRequest["execution"];
  diagnosticsContext: RuntimeDiagnosticsContext;
  executionSettings?: unknown;
  interruption?: unknown;
  language?: unknown;
};

type LabStartRunAllocation = {
  promptProvenance?: PromptProvenance;
  startAttempt?: { attemptId: string; requestJson: string };
};

type RuntimeUnavailableReason = "missing_binding" | LabRuntimeUnanswered;

/** The Run a runtime route's path names, trimmed, or Lab's refusal when it names none. */
export const labRunIdOf = (param: string) => {
  const runId = param.trim();

  return runId.length > 0
    ? Effect.succeed(runId)
    : Effect.fail(refused(400, { error: "missing_run_id" }));
};

/** Lab's database, once it holds the Run, or Lab's refusal. */
export const requireLabRun = (env: LabEnvironmentCapabilities, runId: string) =>
  Effect.gen(function* () {
    const statements = yield* labStatements(env);

    if (!(yield* Effect.orDie(statements(labRunExists(runId)))))
      return yield* refused(404, { error: "lab_run_not_found" });

    return statements;
  });

/** Runtime's binding, or Lab's refusal when Lab has none. */
const requireRuntime = (env: LabEnvironmentCapabilities) =>
  env.RUNTIME_WORKER === undefined
    ? Effect.fail(runtimeWorkerUnavailable("missing_binding"))
    : Effect.succeed(env.RUNTIME_WORKER);

/** A Run's startup, as the page polls it. */
export const readLabRunStartup = (env: LabEnvironmentCapabilities, param: string) =>
  Effect.gen(function* () {
    const runId = yield* labRunIdOf(param);
    const statements = yield* labStatements(env);
    const now = yield* Clock.currentTimeMillis;
    const state = yield* Effect.orDie(statements(resolveOverdueLabStartup(runId, now)));

    if (state === null) return yield* refused(404, { error: "lab_run_not_found" });
    yield* Effect.orDie(wakeLabStartupDeadline(env, runId));

    return yield* labJson(env, toLabStartupDisposition(state));
  });

/** Runtime's health, as Runtime answers it. */
export const readLabRuntimeHealth = (env: LabEnvironmentCapabilities) =>
  Effect.gen(function* () {
    const runtime = yield* requireRuntime(env);

    return yield* relayRuntimeAnswer(
      env,
      yield* callLabRuntime(runtime, (methods) => methods.checkHealth()),
    );
  });

/** The Conversations and executions Runtime's catalog offers. */
export const listLabConversationSelections = (env: LabEnvironmentCapabilities) =>
  Effect.gen(function* () {
    const runtime = yield* requireRuntime(env);

    return yield* relayRuntimeAnswer(
      env,
      yield* callLabRuntime(runtime, (methods) => methods.listConversationSelections()),
    );
  });

/** A connection exchange the page repeats for its Run, which Runtime answers. */
export const continueLabRunConnection = (
  env: LabEnvironmentCapabilities,
  param: string,
  exchange: RuntimeConnectionExchange,
) =>
  Effect.gen(function* () {
    const runId = yield* labRunIdOf(param);
    yield* requireLabRun(env, runId);
    const runtime = yield* requireRuntime(env);

    return yield* relayRuntimeAnswer(
      env,
      yield* callLabRuntime(runtime, (methods) => methods.continueConnection(runId, exchange)),
    );
  });

/**
 * The page's Start of a Run: Lab allocates the Run and arms its startup deadline, Runtime's catalog
 * checks the input, and Runtime starts it. Every answer after the allocation names the Run.
 */
export const startLabRun = (env: LabEnvironmentCapabilities, start: typeof LabRunStart.Type) =>
  Effect.gen(function* () {
    const promptProvenance = start.promptProvenance;

    if (promptProvenance !== undefined && !isPromptProvenance(promptProvenance))
      return yield* refused(400, { error: "invalid_prompt_provenance" });
    const statements = yield* labStatements(env);

    const runOptions: LabStartRunAllocation =
      promptProvenance === undefined ? {} : { promptProvenance };

    if (start.attemptId !== undefined)
      runOptions.startAttempt = { attemptId: start.attemptId, requestJson: JSON.stringify(start) };

    const labRun = yield* statements(createLabRun(runOptions)).pipe(
      Effect.catchTags({
        LabStartAttemptConflict: () =>
          Effect.fail(refused(409, { error: "lab_start_attempt_conflict" })),
        LabDatabaseUnavailable: (failure) => Effect.die(failure),
      }),
    );

    const runId = labRun.runId;
    const expiresAt = labRun.startedAt + labStartupBudgetMs;

    const ranRefused = (status: number, body: LabRouteRefused["body"]) =>
      refused(status, body, labRunHeaders(labRun));

    // Only the Start that allocated the Run records its setup failure. The page's repeat of that
    // Start finds the Run already allocated, and the first Start may still be starting it.
    const recordSetupFailure = labRun.created
      ? recordRuntimeFailedEnd(statements, runId)
      : Effect.void;

    // A Start Runtime did not answer, or refused other than as in progress, wakes the deadline
    // owner whichever Start allocated the Run: the first may have been dropped before it reached
    // Runtime, and then nothing else would wake it before the deadline.
    const settleFailedDispatch = Effect.andThen(
      recordSetupFailure,
      requestLabStartupWake(env, runId),
    );

    const armed = yield* Effect.exit(armLabStartupDeadline(env, runId, expiresAt));

    // An object that refuses, or a call that does not reach it, fails or dies: either way the Run
    // has no deadline.
    if (Exit.isFailure(armed)) {
      const error = Cause.squash(armed.cause);

      yield* logLabSetupFailure(env, {
        runId,
        failureKind: "runtime_worker_unavailable",
        errorText:
          error instanceof LabStartupDeadlineUnavailable
            ? error.reason
            : error instanceof Error
              ? error.message
              : "startup_deadline_unavailable",
        code: "startup_deadline_unavailable",
      });
      yield* recordSetupFailure;

      return yield* ranRefused(503, { error: "startup_deadline_unavailable" });
    }

    if (env.RUNTIME_WORKER === undefined) {
      yield* logLabSetupFailure(env, {
        runId,
        failureKind: "runtime_worker_unavailable",
        errorText: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
        code: "missing_binding",
      });
      yield* recordSetupFailure;

      return yield* runtimeWorkerUnavailable("missing_binding", labRun);
    }

    const runtime = env.RUNTIME_WORKER;

    const diagnosticsContext = {
      surface: "lab",
      environment: readDiagnosticsEnvironment(env),
      appResourceKind: "lab_run",
      appResourceId: runId,
    } satisfies RuntimeDiagnosticsContext;

    const built = yield* Effect.result(
      buildRawInstructionsLabRuntimeStartRequest({
        runId,
        startedAt: labRun.startedAt,
        profile: start.profile,
        connection: start.connection,
        selection: start.selection,
        agentInput: start.agentInput,
        executionSettings: start.executionSettings,
        interruption: start.interruption,
        language: start.language,
        startupExpiresAt: expiresAt,
        diagnosticsContext,
        checkInput: (check) => checkLabConversationInput(runtime, check, expiresAt),
      }),
    );

    if (Result.isFailure(built)) {
      const error = built.failure;

      if (error instanceof LabConversationInputCheckUnavailable) {
        yield* logLabSetupFailure(env, {
          runId,
          failureKind: "runtime_worker_unavailable",
          errorText: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
          code: error.reason,
        });
        yield* recordSetupFailure;

        return yield* runtimeWorkerUnavailable(error.reason, labRun);
      }

      const code = error.code;

      yield* logLabSetupFailure(env, {
        runId,
        failureKind: "provider_signaling",
        errorText: code,
        code,
      });
      yield* recordSetupFailure;

      // A combination Runtime cannot start is unavailable, as Runtime's Start answers it.
      if (isMissingCredentialsRefusal(code)) return yield* ranRefused(503, { error: code });

      return yield* ranRefused(400, { error: code });
    }

    const runtimeStartRequest = built.success;

    const dispatch = yield* Effect.orDie(
      statements(recordLabRuntimeDispatchIntent(runId, yield* Clock.currentTimeMillis)),
    );

    if (
      dispatch === null ||
      dispatch.status === "failed" ||
      dispatch.dispatchIntentAt === null ||
      (yield* Clock.currentTimeMillis) >= dispatch.expiresAt
    )
      return yield* ranRefused(409, { error: "lab_startup_expired" });

    const answer = yield* callLabRuntime(
      runtime,
      (methods) => methods.startRun(runtimeStartRequest),
      expiresAt,
    );

    if (answer.kind === "unanswered") {
      yield* logLabSetupFailure(env, {
        runId,
        failureKind: "runtime_worker_unavailable",
        errorText: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
        code: answer.reason,
      });
      // The browser receives a failure either way. The required stop resolves whether Runtime
      // received this Start: it ends an accepted Run, or fences one it never accepted.
      yield* settleFailedDispatch;

      return yield* runtimeWorkerUnavailable(answer.reason, labRun);
    }

    if (answer.kind === "answered") {
      const summary = settingsSummaryOf(answer.value.diagnostics);

      // The run page's settings must not change provider call success.
      if (summary !== null)
        yield* Effect.exit(statements(recordLabRunSettings({ runId, settingsSummary: summary })));
    } else if (!isStartInProgress(answer.refusal)) {
      yield* logLabSetupFailure(env, {
        runId,
        failureKind: "provider_signaling",
        errorText: describeRuntimeRefusal(answer.refusal),
        code: `runtime_http_${answer.refusal.status}`,
      });
      yield* settleFailedDispatch;
    }

    return yield* Effect.map(relayRuntimeAnswer(env, answer), withLabRun(labRun));
  });

/** The page's Stop of its Run, with the end reason it asks for, which Runtime answers. */
export const stopLabRun = (
  env: LabEnvironmentCapabilities,
  param: string,
  body: typeof LabRunStop.Type,
) =>
  Effect.gen(function* () {
    const runId = yield* labRunIdOf(param);
    yield* requireLabRun(env, runId);
    const runtime = yield* requireRuntime(env);
    const endReason = readCompletionEndReason(body.endReason);

    if (endReason === null) return yield* refused(400, { error: "invalid_end_reason" });
    const stop: RunStopRequest = { endReason, source: "browser_close" };

    return yield* relayRuntimeAnswer(
      env,
      yield* callLabRuntime(runtime, (methods) => methods.stopRun(runId, stop)),
      runStopStatus,
    );
  });

/**
 * Attaches a browser's live media to an existing Lab Run: Lab authorizes the Run and forwards
 * the WebSocket upgrade privately to Runtime, whose Run accepts one attachment, and only with its
 * attachment token. RPC cannot carry a socket, so the upgrade stays an HTTP request over the
 * binding, and Runtime's upgraded response, which carries the attachment itself, is returned
 * unchanged.
 */
export const attachLabRunMedia = (env: LabEnvironmentCapabilities, param: string) =>
  Effect.gen(function* () {
    const runId = yield* labRunIdOf(param);
    const request = yield* webRequest;

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return yield* refused(426, { error: "media_attachment_upgrade_required" });
    yield* requireLabRun(env, runId);
    const runtime = yield* requireRuntime(env);

    const attached = yield* Effect.exit(forwardMediaAttachment(runtime, runId, request));

    if (Exit.isFailure(attached))
      return yield* runtimeWorkerUnavailable("service_binding_fetch_failed");

    return HttpServerResponse.raw(attached.value, { status: attached.value.status });
  });

/**
 * Forwards a Run's media WebSocket upgrade to Runtime over its binding, whose `fetch` is the
 * platform's promise: RPC cannot carry a socket. The upgrade keeps its headers, the subprotocols
 * that carry the Run's attachment token among them, which the Run checks, but not the page's
 * `Origin`: Lab checked it before its router (labAccess.ts), and forwards the upgrade as its own.
 */
const forwardMediaAttachment = (runtime: RuntimeBinding, runId: string, request: Request) =>
  Effect.tryPromise(() => {
    const headers = new Headers(request.headers);
    headers.delete("Origin");

    return runtime.fetch(
      // The binding routes by path alone; the request's own origin names no destination.
      new Request(
        new URL(`/_runtime/controllers/${encodeURIComponent(runId)}/attachment`, request.url),
        { headers },
      ),
    );
  });

/** The page's report that its Run's media is ready, which Runtime answers. */
export const reportLabRunMediaReady = (env: LabEnvironmentCapabilities, param: string) =>
  Effect.gen(function* () {
    const runId = yield* labRunIdOf(param);
    yield* requireLabRun(env, runId);
    const runtime = yield* requireRuntime(env);

    return yield* relayRuntimeAnswer(
      env,
      yield* callLabRuntime(runtime, (methods) => methods.reportMediaReady(runId)),
    );
  });

/** The Run a presence report or an event stream names in its query, trimmed, or Lab's refusal. */
export const queriedRunId = (runId: string | null | undefined) => {
  const named = safeString(runId, "");

  return named.length > 0
    ? Effect.succeed(named)
    : Effect.fail(refused(400, { error: "missing_run_id" }));
};

/** Whether the page still has its Run's media, which Runtime hears. */
export const reportLabRunPresence = (
  env: LabEnvironmentCapabilities,
  queried: string | undefined,
  mediaPresent: boolean,
) =>
  Effect.gen(function* () {
    const runId = yield* queriedRunId(queried);
    yield* requireLabRun(env, runId);
    const runtime = yield* requireRuntime(env);

    return yield* relayRuntimeAnswer(
      env,
      yield* callLabRuntime(runtime, (methods) => methods.reportPresence(runId, mediaPresent)),
    );
  });

/** Runtime's live event stream, relayed to the page as Runtime sends it. */
export const relayLabRunEvents = (env: LabEnvironmentCapabilities) =>
  Effect.gen(function* () {
    const url = new URL((yield* HttpServerRequest.HttpServerRequest).originalUrl);
    const runId = yield* queriedRunId(url.searchParams.get("runId"));
    yield* requireLabRun(env, runId);
    const runtime = yield* requireRuntime(env);
    const query: Mutable<RunEventsQuery> = {};
    const durationMs = url.searchParams.get("durationMs");
    const sessionId = url.searchParams.get("sessionId");

    if (durationMs !== null) query.durationMs = durationMs;

    if (sessionId !== null) query.sessionId = sessionId;

    const answer = yield* callLabRuntime(runtime, (methods) => methods.openRunEvents(runId, query));

    if (answer.kind !== "answered") return yield* relayRuntimeAnswer(env, answer);
    const headers = yield* labCorsHeaders(env);
    headers.set("Cache-Control", "no-store");
    headers.set("Connection", "keep-alive");

    return HttpServerResponse.stream(answer.value, {
      headers,
      contentType: "text/event-stream; charset=utf-8",
    });
  });

/** Arms the Run's startup deadline; Lab cannot start a Run without one. */
const armLabStartupDeadline = (
  env: LabEnvironmentCapabilities,
  runId: string,
  expiresAt: number,
): Effect.Effect<void, LabStartupDeadlineUnavailable> =>
  env.LAB_STARTUP_DEADLINE === undefined
    ? Effect.fail(new LabStartupDeadlineUnavailable({ reason: "missing_startup_deadline" }))
    : env.LAB_STARTUP_DEADLINE.arm(runId, expiresAt);

/** Asks the Run's startup deadline to settle the Run's start now. */
const wakeLabStartupDeadline = (
  env: LabEnvironmentCapabilities,
  runId: string,
): Effect.Effect<void, LabStartupDeadlineUnavailable> =>
  env.LAB_STARTUP_DEADLINE === undefined ? Effect.void : env.LAB_STARTUP_DEADLINE.wake(runId);

/**
 * The deadline owner sends the failed Start's required stop now; its schedule remains the
 * fallback, so a wake that fails, or dies, changes nothing here.
 */
const requestLabStartupWake = (env: LabEnvironmentCapabilities, runId: string) =>
  wakeLabStartupDeadline(env, runId).pipe(Effect.exit, Effect.asVoid);

/** Records that the Run failed to start: its terminal result, or its end once Runtime may hold it. */
const recordRuntimeFailedEnd = (statements: LabStatementsRunner, runId: string) =>
  Effect.gen(function* () {
    const state = yield* statements(
      decideLabStartup({
        runId,
        decision: "failed",
        reason: "definitive_setup_failure",
        now: yield* Clock.currentTimeMillis,
      }),
    );

    if (state?.dispatchIntentAt === null) {
      yield* statements(
        persistLabTerminalResult({
          runId,
          outcome: "failed_to_start",
          endedAt: yield* Clock.currentTimeMillis,
          runtimeUsage: completeEmptyRuntimeUsage,
        }),
      );

      return;
    }

    yield* statements(
      recordLabRunSetupFailureEnd({ runId, endedAt: yield* Clock.currentTimeMillis }),
    );
  }).pipe(Effect.orDie);

/**
 * Runtime's refusal of a repeated Start while the Run's first Start is still starting it: the Run
 * has not failed, and the first Start settles it.
 */
const isStartInProgress = (refusal: LabRuntimeRefusal) =>
  refusal.status === 409 && refusal.error === "runtime_controller_start_in_progress";

/** Lab's refusal when Runtime cannot be reached, naming the Run a start allocated, if any. */
function runtimeWorkerUnavailable(
  reason: RuntimeUnavailableReason,
  labRun: LabRunIdentity | null = null,
) {
  return refused(
    503,
    {
      error: "runtime_worker_unavailable",
      reason,
      message: "Runtime Worker is not reachable through the RUNTIME_WORKER service binding.",
      recovery:
        "Start the Runtime Worker first, restart the Lab Worker, then check /_api/runtime/health.",
    },
    labRun === null ? {} : labRunHeaders(labRun),
  );
}

/**
 * A refusal's body as Runtime answers it: its error code, its message, and the Run, exchange and
 * acceptance a connection's refusal names. A refusal that names no error has no body.
 */
function refusalBody(refusal: LabRuntimeRefusal): RefusalBody | null {
  if (refusal.error === undefined) return null;
  const body: RefusalBody = { error: refusal.error };

  if (refusal.detail !== undefined) body.message = refusal.detail;

  if (refusal.acceptance !== undefined) body.acceptance = refusal.acceptance;

  if (refusal.runId !== undefined) body.runId = refusal.runId;

  if (refusal.exchangeId !== undefined) body.exchangeId = refusal.exchangeId;

  return body;
}

/**
 * Runtime's answer as the page reads it: the method's value, with the status Runtime gives it, or
 * Runtime's refusal with its own status and body, or Lab's refusal when Runtime was unreachable.
 * Runtime's bodies are relayed as Runtime answered them, without Lab's redaction.
 */
function relayRuntimeAnswer<Value>(
  env: LabEnvironmentCapabilities,
  answer: LabRuntimeAnswer<Value>,
  status: (value: Value) => number = () => 200,
) {
  if (answer.kind === "answered")
    return runtimeJson(env, JSON.stringify(answer.value), status(answer.value));

  if (answer.kind === "refused") {
    const body = refusalBody(answer.refusal);

    return runtimeJson(env, body === null ? null : JSON.stringify(body), answer.refusal.status);
  }

  return Effect.fail(runtimeWorkerUnavailable(answer.reason));
}

/** A JSON body from Runtime, with Lab's CORS headers; none for a refusal without one. */
const runtimeJson = (env: LabEnvironmentCapabilities, json: string | null, status: number) =>
  Effect.map(labCorsHeaders(env), (headers) => {
    headers.set("Cache-Control", "no-store");

    return json === null
      ? HttpServerResponse.empty({ status, headers })
      : HttpServerResponse.text(json, { status, headers, contentType: "application/json" });
  });

/**
 * The model and output cap Runtime's Start reports in its diagnostics' settings summary, which
 * the run page shows; other settings are not read.
 */
const SettingsSummary = Schema.Struct({
  settingsSummary: Schema.Struct({
    model: Schema.optionalKey(Schema.String),
    maxOutputTokens: Schema.optionalKey(Schema.Union([Schema.Literal("inf"), Schema.Finite])),
  }),
});

const decodeSettingsSummary = Schema.decodeUnknownOption(SettingsSummary);

/** The settings summary in a Start's diagnostics, when they hold one. */
function settingsSummaryOf(
  diagnostics: RuntimeConnectionResult["diagnostics"],
): typeof SettingsSummary.Type.settingsSummary | null {
  return Option.match(decodeSettingsSummary(diagnostics), {
    onSome: ({ settingsSummary }) => settingsSummary,
    onNone: () => null,
  });
}

/**
 * Lab's structured log line for a Start it could not set up, with the Run and the reason: one JSON
 * object on the error stream, which Workers Logs keeps (`worker/shared/structuredLog.ts`), or on
 * the log a test gives Lab. Lab records no diagnostics of its own.
 */
const logLabSetupFailure = (
  env: LabEnvironmentCapabilities,
  failure: Readonly<{ runId: string; failureKind: string; errorText: string; code: string }>,
) =>
  Effect.sync(() =>
    (env.log ?? consoleLog).error({
      event: "lab_setup_failed",
      runId: failure.runId,
      failureKind: failure.failureKind,
      code: failure.code,
      reason: failure.errorText,
      service: "voiceflare-lab",
    }),
  );

/** Runtime's refusal as the log names it: its error and message, or its status. */
function describeRuntimeRefusal(refusal: LabRuntimeRefusal): string {
  if (refusal.error === undefined) return `Runtime call failed with HTTP ${refusal.status}.`;

  return refusal.detail === undefined ? refusal.error : `${refusal.error}: ${refusal.detail}`;
}

/** A Start's prompt provenance as Lab keeps it: its prompt, its file's name if any, and its hash. */
export function isPromptProvenance<Value>(value: Value): value is Value & PromptProvenance {
  return (
    isRecord(value) &&
    typeof value.promptId === "string" &&
    value.promptId.trim().length > 0 &&
    (value.promptFileName === undefined ||
      (typeof value.promptFileName === "string" && value.promptFileName.trim().length > 0)) &&
    typeof value.contentHash === "string" &&
    value.contentHash.trim().length > 0
  );
}

function isRecord<Value>(value: Value): value is Value & JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readCompletionEndReason<Value>(value: Value): RuntimeStopEndReason | null {
  if (value === undefined) return "participant_stopped";

  // Only a silence limit ends a Run as silent: no Stop names it.
  return isRuntimeEndReason(value) && value !== "participant_silent" ? value : null;
}

/** A Start Lab could not build for Runtime, named by the reason it failed. */
class LabStartUnbuilt extends Data.TaggedError("LabStartUnbuilt")<{ readonly code: string }> {}

/** Runtime could not answer the check of a Start's input: the Start fails as unreachable. */
class LabConversationInputCheckUnavailable extends Data.TaggedError(
  "LabConversationInputCheckUnavailable",
)<{ readonly reason: LabRuntimeUnanswered }> {}

/**
 * The response Lab gave input its Conversation rejects when Lab decoded that input itself; it
 * keeps that response now that Runtime's catalog decides.
 */
const labRejectedConversationInput = "The boundary schema rejected the input";

/** Why a Start Lab could not build failed: its input, or Runtime unreachable for its check. */
type LabStartBuildFailure = LabStartUnbuilt | LabConversationInputCheckUnavailable;

/**
 * Asks Runtime's catalog whether the selected Conversation accepts the input, and its execution
 * the settings, before any Run starts. A refusal fails with the code Lab answers with; an
 * unreachable Runtime fails with `LabConversationInputCheckUnavailable`.
 */
const checkLabConversationInput = (
  runtime: RuntimeBinding,
  check: ConversationInputCheck,
  expiresAt: number,
): Effect.Effect<void, LabStartBuildFailure> =>
  Effect.gen(function* () {
    const answer = yield* callLabRuntime(
      runtime,
      (methods) => methods.checkConversationInput(check),
      expiresAt,
    );

    if (answer.kind === "answered") return;

    if (answer.kind === "unanswered")
      return yield* new LabConversationInputCheckUnavailable({ reason: answer.reason });

    // Runtime refuses input it cannot accept with 400 and its code; any other refusal means the
    // check itself could not be made.
    const unchecked = new LabConversationInputCheckUnavailable({
      reason: "service_binding_unavailable",
    });

    if (answer.refusal.status !== 400) return yield* unchecked;
    const { error } = answer.refusal;

    const verdict = yield* Effect.try({
      try: () => decodeConversationInputRefusal({ error }),
      catch: () => unchecked,
    });

    return yield* new LabStartUnbuilt({
      code: verdict === "invalid_conversation_input" ? labRejectedConversationInput : verdict,
    });
  });

/**
 * Lab's Start for Runtime, once Runtime's catalog accepted its input, or why it failed. The page's
 * fields pass as it sent them: Lab fills in no setting and no language, so a Start without them is
 * refused as Runtime refuses it, `invalid_execution_settings` or `invalid_language`.
 */
function buildRawInstructionsLabRuntimeStartRequest({
  runId,
  startedAt,
  profile,
  connection,
  selection: selected,
  agentInput,
  executionSettings,
  interruption,
  language,
  startupExpiresAt,
  diagnosticsContext,
  checkInput,
}: Readonly<{
  runId: string;
  startedAt: number;
  profile: string;
  connection: RuntimeConnectionExchange;
  /** The selection and input as the API decoded them (`LabRunStart`). */
  selection: ConversationSelection;
  agentInput: Schema.MutableJson;
  /** The selected execution's settings, which Start and the selected execution validate. */
  executionSettings: unknown;
  /** The run's interruption setting, which Start validates; none gives Runtime's default. */
  interruption: unknown;
  /** The participant's language tag, which Start and the selected execution validate. */
  language: unknown;
  startupExpiresAt: number;
  diagnosticsContext: RuntimeDiagnosticsContext;
  checkInput: (check: ConversationInputCheck) => Effect.Effect<void, LabStartBuildFailure>;
}>): Effect.Effect<RuntimeStartRequest, LabStartBuildFailure> {
  return Effect.gen(function* () {
    const runtimeStartCandidate: RawInstructionsRuntimeStartCandidate = {
      runId,
      createdAt: startedAt,
      selection: selected,
      profile,
      connection,
      startupExpiresAt,
      execution: { agentInput },
      diagnosticsContext,
    };

    if (executionSettings !== undefined)
      runtimeStartCandidate.executionSettings = executionSettings;

    if (interruption !== undefined) runtimeStartCandidate.interruption = interruption;

    if (language !== undefined) runtimeStartCandidate.language = language;

    const parsed = parseRuntimeStartRequest(runtimeStartCandidate);

    if (!parsed.ok) return yield* new LabStartUnbuilt({ code: parsed.error });
    const start = parsed.value;

    // Runtime's catalog decides whether the selection exists and accepts this input, and the
    // selected execution whether it can prepare these settings for this language, before Lab
    // dispatches its Start.
    yield* checkInput({
      selection: start.selection,
      agentInput: start.execution.agentInput,
      executionSettings: start.executionSettings,
      language: start.language,
    });

    return start;
  });
}
