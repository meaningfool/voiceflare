/**
 * Realtime's part of the host: a Start with the `realtime-v1` profile prepares the Realtime
 * settings and creates the OpenAI call from the browser's offer, once the Run exists;
 * the call's side connection then opens, and its server events re-enter the inbox. Commands go
 * to the side connection or the call: a command the side connection cannot carry is reported
 * unavailable, and a hang-up is bounded by its own timeout and by what is left of Ending.
 *
 * Every OpenAI server event is recorded as observed (`realtime.provider_event_observed`), except
 * word-by-word fragments (`*.delta`): the event that closes their message, such as its `.done`,
 * or the reply's `response.done` when the reply was cut, carries the first fragment's time and the
 * count, and the Run's summary carries the fragments of messages that never closed.
 *
 * A call created before the execution connected is stored as soon as OpenAI names it, so a
 * restart before the handle was stored hangs that call up too. A Run that began ending
 * while OpenAI created its call has that call hung up, and its Start fails: no answer is kept or
 * given for a call already gone. OpenAI may name a call only once its creation stopped waiting for
 * it, as when the Start failed at its deadline: that call is stored nowhere, since its Run may have
 * been purged, or another Run created in its place, by then, and it is hung up at once, best effort,
 * with no record. The browser joins the call through OpenAI's answer, so a separate media
 * attachment is refused.
 *
 * The object retains every task this part leaves running (`background.ts`): the side
 * connection's opening, with the release of a socket whose upgrade arrives too late, and each
 * hang-up, which the alarm also waits for. Once the Run's session is no longer needed, a side
 * connection still being opened stops trying.
 *
 * The part brings its own driver, OpenAI's unless the Runtime's entry gives another, and declares
 * its own diagnostic kinds (`realtimeDiagnostics`); it applies the voice Gate's options at OpenAI's
 * edge (`realtimeGate.ts`). A local build may host Realtime on the stand-in at OpenAI's edge
 * (`worker/providers/openaiRealtime/testing/standInDriver.ts`), which reads no key: the Start is
 * still refused without OpenAI's key, as on OpenAI, and the driver it reaches is the stand-in.
 *
 * Piece: host
 * Implements: none
 * I/O: the OpenAI Realtime call, its side connection and its hang-up.
 */
import { Context, Effect, Fiber, Layer, Redacted, Result, Schema } from "effect";
import {
  decodeConversationOffer,
  realtimeConnectionSetup,
} from "../../../providers/openaiRealtime/connection.ts";
import { realtimeCredentials } from "../../../providers/openaiRealtime/credentials.ts";
import {
  openAiRealtimeDriver,
  RealtimeDriver,
  type RealtimeDriverLayer,
} from "../../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import {
  decodeRealtimeSessionSettings,
  prepareRealtimeSettings,
  realtimeUsageModels,
  summarizePreparedModelSession,
  type RealtimeSessionSettings,
} from "../../../providers/openaiRealtime/preparedModelSession.ts";
import {
  decodeRealtimeExecutionSettings,
  realtimeExecutionSettingsSchema,
  realtimeLanguages,
  realtimeRecommendedSettings,
  type RealtimeExecutionSettings,
} from "../../../providers/openaiRealtime/settings.ts";
import { realtimeUsageDeclarations } from "../../../providers/openaiRealtime/usage.ts";
import { realtimeResultWarnings } from "../../../providers/openaiRealtime/warnings.ts";
import {
  executionDiagnostics,
  type ProviderEventFields,
} from "../../../providers/openaiRealtime/diagnostics.ts";
import { missingCredentialsRefusal } from "../../../shared/contracts/conversationSelection.ts";
import { diagnosticCode } from "../../../shared/diagnosticPayload.ts";
import { checkProviderLanguage } from "../../../shared/contracts/languages.ts";
import {
  connectionPayloadSchema,
  realtimeConnectionProfile,
} from "../../../shared/contracts/runtimeConnection.ts";
import {
  callSession,
  createCall,
  hangUpCall,
  openSide,
  type ProviderObservation,
  type SideConnection,
} from "../../executions/realtime/driver.ts";
import { readHandle } from "../../executions/realtime/handle.ts";
import { procedureOfEventId } from "../../executions/realtime/procedures.ts";
import type { RealtimeCommand, RealtimeRaw } from "../../executions/realtime/messages.ts";
import type { Interruption } from "../../executions/contract/interruption.ts";
import { realtimeCapabilities, realtimeExecution } from "../../executions/realtime/performer.ts";
import { timerAt } from "../../lifecycle/lifecycle.ts";
import type { UnclosedFragments } from "../hostDiagnostics.ts";
import { HostBackground } from "../background.ts";
import { withDeclaredUsage } from "../declaredUsage.ts";
import { executionDiagnostic } from "../diagnosticCatalog.ts";
import { ProviderFailed, RequestConflict, RequestInvalid, Unavailable } from "../errors.ts";
import type { Phase } from "../../lifecycle/phases.ts";
import type {
  ExecutionOffer,
  ExecutionSelection,
  ExecutionStartCheck,
  ExecutionStartRefusal,
  HostedExecution,
} from "../declaration.ts";
import {
  interruptionOf,
  type Degradation,
  type ExecutionHosting,
  type StartFailure,
  type ToolCallSource,
} from "../execution.ts";
import { settingsJsonSchema } from "../executionSettings.ts";
import { openRealtime, realtimeGate, type RealtimeGate } from "./realtimeGate.ts";
import { HostCredentials, HostGate } from "../services.ts";
import type { StoredStart } from "../storedState.ts";
import { RunStore, type RunStoreService } from "../store.ts";

type RealtimeHostServices = Readonly<{
  /** Where the tasks the part leaves running are retained (`background.ts`). */
  background: HostBackground["Service"];
  store: RunStoreService;
  credentials: HostCredentials["Service"];
  driver: RealtimeDriver["Service"];
  /** The voice Gate's test options this Runtime applies, or none (`gate.ts`). */
  gate: HostGate["Service"];
  /**
   * The host's own services, its clock among them, which the side connection's callbacks run
   * with: the platform calls them outside any Effect.
   */
  runtime: Context.Context<never>;
}>;

const refuse = (failure: StartFailure["failure"]) =>
  Effect.fail<StartFailure>({ failure, acceptance: "not_accepted" });

/**
 * Realtime's check of a Start's settings and language, at Start and in the catalog's input check
 * alike: every setting it declares, and a language its transcription supports, whatever its case,
 * which the session then names as Realtime does (`realtimeLanguages`).
 */
function readStart(
  start: Pick<ExecutionStartCheck, "executionSettings" | "language">,
): Result.Result<
  Readonly<{ settings: RealtimeExecutionSettings; language: string }>,
  ExecutionStartRefusal
> {
  const settings = decodeRealtimeExecutionSettings(start.executionSettings);

  if (settings === null) return Result.fail("invalid_execution_settings");

  return Result.map(
    checkProviderLanguage(realtimeLanguages, start.language, settings.voice),
    (language) => ({ settings, language }),
  );
}

function executionOf(settings: RealtimeSessionSettings, interruption: Interruption) {
  return withDeclaredUsage(
    realtimeExecution({
      turnDetection: {
        type: settings.inputAudio.turnDetection.type,
        eagerness: settings.inputAudio.turnDetection.eagerness ?? "low",
      },
      interruption,
    }),
    realtimeUsageDeclarations,
  );
}

/**
 * The degradation a Realtime provider failure records (#1154, #1156):
 *
 * - a reply OpenAI ends on its own while live is the session message
 *   `agent_response_<status>`; the same reply's failure in closing records none;
 * - the opening reply that the side connection could not carry while live is the session's
 *   failure; any other command it could not carry, such as a move's or a cancel's, records none;
 * - a wait's expiry records none;
 * - a side connection lost, and an OpenAI error naming a command, record none as a failure; the
 *   error is OpenAI's `provider_error`, which its observation records (`realtimeHost`);
 * - an error event on the side connection without its close is no failure: the Run goes on, and
 *   the host records it as `sidebandError`.
 */
function realtimeDegradation(
  code: string | null,
  phase: Phase,
  openingUnsent: boolean,
): Degradation | null {
  if (phase !== "live") return null;

  if (code === "side_unavailable" && openingUnsent)
    return {
      kind: "session_failed",
      source: "runtime_controller",
      errorText: "provider_command:provider_command_send_failed",
    };
  const status = code?.startsWith("response_") === true ? code.slice("response_".length) : null;

  return status === null
    ? null
    : {
        kind: "session_message",
        source: "runtime_controller",
        errorText: `agent_response_${status}`,
      };
}

/**
 * The record of an error event on the side connection (#1158): `sideband_websocket`, whatever
 * the event says, while the connection still admits messages.
 */
const sidebandError: Degradation = {
  kind: "sideband_websocket",
  source: "realtime_execution",
  errorText: "OpenAI sideband WebSocket closed unexpectedly.",
};

/** The drivers' own messages, which no OpenAI server event carried. */
const driversOwn: ReadonlySet<RealtimeRaw["type"]> = new Set([
  "call.connected",
  "call.hung_up",
  "call.lost",
  "side.error",
  "side.unavailable",
]);

/** The suffix of OpenAI's word-by-word fragments, such as `response.output_audio_transcript.delta`. */
const fragmentSuffix = ".delta";

/** The suffixes of the events that close a message's fragments: `.done`, or a transcription's. */
const closingSuffixes = [".done", ".completed", ".failed"];

/** One OpenAI message whose fragments arrived, and which has not closed yet. */
type OpenMessage = Readonly<{
  /** The fragments' type without its suffix: the message's `.done` or `.completed` extends it. */
  stream: string;
  fragments: UnclosedFragments;
}>;

/** Whether `event` is about the message whose fragments `open` holds: its item, else its reply. */
function sameMessage(open: OpenMessage, event: ProviderEventFields): boolean {
  const { itemId, responseId } = open.fragments;

  if (itemId !== undefined && event.itemId !== undefined) return itemId === event.itemId;

  return responseId === undefined || event.responseId === undefined
    ? true
    : responseId === event.responseId;
}

/**
 * Whether `event` closes the message `open` holds: its own end, such as the transcript's `.done`
 * or the transcription's `.completed` or `.failed`, or the end of the reply it belongs to, as a
 * cut reply's `response.done`.
 */
function closes(open: OpenMessage, event: ProviderEventFields): boolean {
  const type = event.providerEventType;

  if (type === "response.done" && open.fragments.responseId !== undefined)
    return open.fragments.responseId === event.responseId;

  return (
    closingSuffixes.some((suffix) => type === `${open.stream}${suffix}`) && sameMessage(open, event)
  );
}

/** The diagnostic kinds Realtime's part records beside the host's (`diagnosticCatalog.ts`). */
const realtimeDiagnostics = {
  "realtime.provider_event_observed": executionDiagnostic({
    // Version 3: an error's free-text `message` left the payload.
    version: 3,
    about:
      "One of OpenAI's server events, without its content. Word-by-word fragments have none: the event that closes their message carries the first one's time and their count.",
    visibility: "trace",
    severity: "info",
    payload: executionDiagnostics["realtime.provider_event_observed"],
  }),
  "realtime.close_finished": executionDiagnostic({
    version: 2,
    about: "The OpenAI call's hang-up answered.",
    visibility: "operational",
    severity: "info",
    payload: executionDiagnostics["realtime.close_finished"],
  }),
};

/** OpenAI's key, the one credential Realtime's model needs. */
const [openAiKeyName] = realtimeCredentials;

function realtimeHost(
  services: RealtimeHostServices,
): ExecutionHosting<RealtimeRaw, RealtimeCommand, typeof realtimeDiagnostics> {
  const { background, store, credentials } = services;
  const openAiKey = () => credentials.credential(openAiKeyName);
  const runSync = Effect.runSyncWith(services.runtime);

  const withDriver = <A>(effect: Effect.Effect<A, never, RealtimeDriver>) =>
    Effect.provideService(effect, RealtimeDriver, services.driver);

  return (context) => {
    let side: SideConnection | null = null;
    /** The Run's id, from its Start, once connected or restored: its hang-ups carry it. */
    let runId: string | null = null;
    let callId: string | null = null;
    let creating = false;
    let abandoned = false;
    /** The side connection's opening while it runs, which the session's close stops. */
    let opening: Fiber.Fiber<void> | null = null;
    /** What OpenAI said of each tool call: its response and its arguments' size. */
    const toolCalls = new Map<string, ToolCallSource>();
    /** The Gate's options at OpenAI's edge, from the Run's Start; none before it. */
    let gate: RealtimeGate = openRealtime;
    /** Whether a reply was asked of OpenAI yet: the first is the opening's. */
    let replied = false;
    /** Whether the side connection could not carry the opening's commands. */
    let openingUnsent = false;
    /** When the side connection was asked for: its failure's time is told from then. */
    let sideRequestedAt: number | null = null;
    /** The OpenAI messages whose fragments arrived and which have not closed, in arrival order. */
    const open: OpenMessage[] = [];

    /**
     * Keeps a fragment for the message it belongs to, or takes the fragments `event` closes:
     * their count and the first one's time.
     */
    const fragments = (
      event: ProviderEventFields,
      at: number,
    ): Readonly<{ firstFragmentAt?: number; fragmentCount?: number }> | null => {
      const type = event.providerEventType;

      if (type.endsWith(fragmentSuffix)) {
        const stream = type.slice(0, -fragmentSuffix.length);

        const index = open.findIndex(
          (message) => message.stream === stream && sameMessage(message, event),
        );

        const held = open[index];

        if (held === undefined)
          open.push({
            stream,
            fragments: {
              providerEventType: type,
              itemId: event.itemId,
              responseId: event.responseId,
              firstFragmentAt: at,
              fragmentCount: 1,
            },
          });
        else
          open[index] = {
            stream,
            fragments: { ...held.fragments, fragmentCount: held.fragments.fragmentCount + 1 },
          };

        return null;
      }

      const closed = open.filter((message) => closes(message, event));

      if (closed.length === 0) return {};
      open.splice(0, open.length, ...open.filter((message) => !closed.includes(message)));

      return {
        firstFragmentAt: Math.min(...closed.map((message) => message.fragments.firstFragmentAt)),
        fragmentCount: closed.reduce((sum, message) => sum + message.fragments.fragmentCount, 0),
      };
    };

    const observe = (observation: ProviderObservation) =>
      Effect.flatMap(
        Effect.clockWith((clock) => clock.currentTimeMillis),
        (at) =>
          Effect.sync(() => {
            for (const call of observation.toolCalls)
              if (!toolCalls.has(call.callId))
                toolCalls.set(call.callId, {
                  responseId: call.responseId,
                  bytes: call.argumentsBytes,
                });
            // An OpenAI error is recorded as the Run's degradation, named by OpenAI's code, or its
            // type without one, before the event's own record (#1156). Its message is free text,
            // which Runtime does not carry, and so is anything in place of a code that has no
            // code's shape (#230).
            const error = observation.error;

            if (error?.degradation === true) {
              const named: Degradation = {
                kind: "provider_error",
                source: "provider",
                errorText: diagnosticCode(error.code ?? error.type ?? "openai_error"),
              };

              context.degrade(
                error.code === null ? named : { ...named, code: diagnosticCode(error.code) },
                at,
              );
            }

            context.publish("session.provider_event", at, observation.summary);
            const event = { ...observation.payload, providerEventType: observation.type };
            const closed = fragments(event, at);

            // A fragment has no record of its own: the event that closes its message counts it.
            if (closed !== null)
              context.record("realtime.provider_event_observed", at, { ...event, ...closed });
          }),
      );

    /** The native side connection calls in here: each event re-enters the pass loop. */
    const native = {
      // Held before the call connected is delivered, so that the pass it leads to, which goes
      // live when browser audio is already ready, sends its opening on it. A Run whose result
      // froze needs no session: the connection closes at once.
      opened: (opened: SideConnection) => {
        if (context.completed()) opened.close();
        else side = opened;
      },
      deliver: (raw: RealtimeRaw) => {
        if (raw.type === "side.error")
          runSync(
            Effect.flatMap(
              Effect.clockWith((clock) => clock.currentTimeMillis),
              (at) => Effect.sync(() => context.degrade(sidebandError, at)),
            ),
          );
        runSync(context.deliver(raw));
      },
      observe: (observation: ProviderObservation) => {
        runSync(observe(observation));
      },
      // The browser is told twice of a side connection that could not open while starting: the
      // connection's failure, with how long it tried and what the connection carried (nothing),
      // then the setup failure it led to (#1170). Once the Run left starting, it is told nothing.
      refused: (reason: string) =>
        runSync(
          Effect.flatMap(
            Effect.clockWith((clock) => clock.currentTimeMillis),
            (at) =>
              Effect.sync(() => {
                if (context.lifecycle()?.phase !== "starting") return;
                context.publish("session.failed", at, {
                  elapsedMs: at - (sideRequestedAt ?? at),
                  message: reason,
                  eventCount: 0,
                  eventTypeCounts: {},
                });
                context.publish("session.failed", at, { message: reason });
              }),
          ),
        ),
    };

    /**
     * A call OpenAI named once its creation stopped waiting, which no Run holds: hung up in the
     * background, best effort, with nothing stored or recorded, since the object's storage may be
     * another Run's by then, or none.
     */
    const orphaned = (target: string) => {
      const apiKey = openAiKey();

      if (apiKey === null) return;
      runSync(
        background.detach(
          withDriver(
            hangUpCall({ apiKey, callId: target, runId, timeoutMs: credentials.hangupTimeoutMs }),
          ),
        ),
      );
    };

    const hangUp = (target: string, of: string | null) =>
      Effect.gen(function* () {
        const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const lifecycle = context.lifecycle();
        const cutoffAt = lifecycle === null ? null : timerAt(lifecycle, "EndingCutoff");

        // Bounded by the hang-up's own timeout, and by what is left of Ending.
        const timeoutMs = Math.max(
          1,
          Math.min(credentials.hangupTimeoutMs, cutoffAt === null ? Infinity : cutoffAt - at),
        );

        const answer = yield* withDriver(
          hangUpCall({
            apiKey: openAiKey() ?? Redacted.make(""),
            callId: target,
            runId: of,
            timeoutMs,
          }),
        );

        if (answer.type === "call.hung_up")
          context.record(
            "realtime.close_finished",
            yield* Effect.clockWith((clock) => clock.currentTimeMillis),
            {
              source: "realtime_execution",
              provider: "openai_realtime",
              result: answer.timedOut
                ? "timed_out"
                : answer.status === "ok"
                  ? "succeeded"
                  : answer.status,
            },
          );

        return answer;
      });

    return {
      prepare: (request) =>
        Effect.gen(function* () {
          const { execution } = request.selection;

          if (execution.id !== realtimeSelection.id || execution.version !== 1)
            return yield* refuse(
              new RequestConflict({ code: "conversation_selection_unavailable" }),
            );

          if (request.profile !== realtimeConnectionProfile)
            return yield* refuse(new RequestConflict({ code: "connection_profile_unavailable" }));
          const read = readStart(request);

          if (Result.isFailure(read))
            return yield* refuse(new RequestInvalid({ code: read.failure }));
          const settings = prepareRealtimeSettings(read.success.settings, read.success.language);

          yield* Effect.try({
            try: () => decodeConversationOffer(request.connection.input),
            catch: (): StartFailure => ({
              failure: new RequestInvalid({ code: "invalid_sdp_offer" }),
              acceptance: "not_accepted",
            }),
          });

          if (openAiKey() === null)
            return yield* refuse(
              new Unavailable({ code: missingCredentialsRefusal(realtimeCredentials) }),
            );

          return { settings, execution: executionOf(settings, interruptionOf(request)) };
        }),
      executionOf: (kept) =>
        executionOf(decodeRealtimeSessionSettings(kept.settings), kept.interruption),
      connect: (kept, request, act) =>
        Effect.gen(function* () {
          runId = kept.runId;
          const now = Effect.clockWith((clock) => clock.currentTimeMillis);

          const creation = act.commands.find(
            (sent): sent is Extract<RealtimeCommand, { op: "create" }> =>
              sent.driver === "call" && sent.op === "create",
          );

          if (creation === undefined)
            return yield* Effect.fail<StartFailure>({
              failure: new RequestConflict({ code: "runtime_controller_start_failed" }),
              acceptance: "accepted",
            });
          const settings = decodeRealtimeSessionSettings(kept.settings);
          const apiKey = openAiKey() ?? Redacted.make("");
          const gated = services.gate();

          if (gated !== null) {
            gate = realtimeGate(gated.options);
            context.record("gate.test_options", yield* now, gated.record);
          }

          yield* context.startup({ stage: "providerRequested", at: yield* now });
          creating = true;

          const created = yield* withDriver(
            createCall({
              apiKey,
              sdp: decodeConversationOffer(request.connection.input).sdp,
              session: gate.callSession(callSession(kept.runId, creation.session, settings)),
              deadlineAt: kept.startupExpiresAt,
              identified: (identified) => {
                // Named once its creation stopped waiting: the call is the Run's no more.
                if (!creating) return orphaned(identified);
                callId ??= identified;
                store.keepCall({ callId: identified });
              },
              retain: background.retain,
            }),
          ).pipe(Effect.ensuring(Effect.sync(() => (creating = false))));

          if (!created.ok) {
            // Without a call's identity, whether one exists is unknown.
            yield* context.startup({
              stage: "providerCreated",
              at: yield* now,
              failure: true,
              cleanup: created.code === "provider_call_missing_call_id" ? "unknown" : "not_needed",
            });
            // The browser is told of the failed creation (#1170).
            context.publish("session.failed", yield* now, { message: created.reason });
            yield* context.deliver({ type: "call.lost" });

            return yield* Effect.fail<StartFailure>({
              failure: new ProviderFailed({
                code:
                  created.code === "provider_call_missing_call_id"
                    ? created.code
                    : "provider_call_failed",
              }),
              acceptance: "accepted",
            });
          }

          const reply = created.reply;
          yield* context.startup({ stage: "providerCreated", at: yield* now });
          callId = reply.callId;
          const lifecycle = context.lifecycle();

          // The Run began ending while OpenAI created its call. A hang-up that came before OpenAI
          // named the call goes now; one that came after went to the call then. The Start fails,
          // and no answer for the call is kept or given.
          if (abandoned || lifecycle?.phase !== "starting") {
            if (abandoned)
              yield* background.awaited(
                Effect.flatMap(hangUp(reply.callId, runId), context.deliver),
              );

            return yield* Effect.fail<StartFailure>({
              failure: new RequestConflict({ code: "runtime_controller_start_failed" }),
              acceptance: "accepted",
            });
          }

          const startingDeadline = timerAt(lifecycle, "Starting");
          sideRequestedAt = yield* now;
          opening = yield* background.detach(
            withDriver(
              openSide({
                apiKey,
                callId: reply.callId,
                retryDeadlineAt: startingDeadline ?? kept.startupExpiresAt,
                models: realtimeUsageModels(settings),
                listener: native,
                retain: background.retain,
              }),
            ),
          );

          const diagnostics = {
            sessionId: reply.callId,
            sessionLocation: reply.sessionLocation,
            upstreamRequestId: reply.upstreamRequestId,
            settingsSummary: summarizePreparedModelSession(settings),
          };

          // The answer is kept with its diagnostics, which a repeated exchange answers with too.
          const answered: StoredStart = {
            ...kept,
            reply: { profile: realtimeConnectionProfile, sdp: reply.answerSdp, diagnostics },
          };
          store.keepStart(answered);

          return { reply: { sdp: reply.answerSdp }, diagnostics, kept: answered };
        }),
      replay: (kept) =>
        kept.reply?.profile !== realtimeConnectionProfile
          ? null
          : {
              reply: { sdp: kept.reply.sdp },
              // Stored JSON, read back as the connection result's payload.
              diagnostics: Schema.decodeUnknownSync(connectionPayloadSchema)(
                kept.reply.diagnostics,
              ),
            },
      command: (sent) =>
        Effect.gen(function* () {
          if (sent.driver === "side") {
            const event = gate.outgoing(sent.event);
            const sentNow = side?.send(event) === true;
            const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
            const procedure = sentNow ? procedureOfEventId(event.event_id) : null;

            if (procedure !== null) context.procedureCommand(procedure, at);

            // Once live, until the first reply was asked for, every command is the opening's.
            // The browser is told of the opening's dispatch, or of its failure, as below (#1170).
            if (!replied && !sentNow && !openingUnsent && context.lifecycle()?.phase === "live") {
              openingUnsent = true;
              context.publishAfterPass("session.failed", at, {
                message: "provider_command:provider_command_send_failed",
              });
            }

            if (!replied && sentNow && event.type === "response.create")
              context.publishAfterPass("session.control_sent", at, {
                controlType: event.type,
                eventId: event.event_id,
              });

            if (event.type === "response.create") replied = true;

            if (!sentNow)
              context.queue({ type: "side.unavailable", event_id: sent.event.event_id });

            return;
          }

          if (sent.op === "create") return; // Only Start creates the call, with the browser's offer.
          const target = sent.callId ?? callId;

          if (target === null) {
            // A call still being created is hung up once OpenAI names it.
            if (creating) abandoned = true;
            else context.queue({ type: "call.hung_up", status: "ok", timedOut: false });

            return;
          }

          yield* background.awaited(Effect.flatMap(hangUp(target, runId), context.deliver));
        }),
      providerMessage: (raw) =>
        driversOwn.has(raw.type) || !("event_id" in raw)
          ? null
          : { eventId: raw.event_id ?? null, fragment: raw.type.endsWith(fragmentSuffix) },
      describe: (sent) =>
        sent.driver === "side"
          ? { command: sent.event.type, id: sent.event.event_id }
          : { command: `call.${sent.op}`, id: sent.op === "hang_up" ? sent.callId : null },
      unclosedFragments: () => open.map((message) => message.fragments),
      sessionId: () => callId,
      toolCall: (id) => toolCalls.get(id) ?? null,
      degradation: (code, phase) => realtimeDegradation(code, phase, openingUnsent),
      attach: () =>
        Effect.succeed(Response.json({ error: "browser_attachment_unavailable" }, { status: 409 })),
      close: Effect.gen(function* () {
        side?.close();
        side = null;
        const stopping = opening;
        opening = null;

        // A side connection still being opened stops trying; a socket whose upgrade is on its
        // way is still released (`retainAcquisition`). The pass that closes the session does not
        // wait for the opening to stop, and may run within it.
        if (stopping !== null) yield* background.detach(Fiber.interrupt(stopping));
      }),
      restore: (kept, handle, call) =>
        Effect.sync(() => {
          runId = kept.runId;
          callId = readHandle(handle)?.callId ?? call?.callId ?? null;
        }),
      releaseLate: (call, of) =>
        openAiKey() === null
          ? Effect.void
          : Effect.asVoid(background.awaited(hangUp(call.callId, of))),
    };
  };
}

/** Realtime's settings, as the catalog publishes them, and those it recommends. */
const realtimeSettings = {
  schema: settingsJsonSchema(realtimeExecutionSettingsSchema),
  recommended: realtimeRecommendedSettings,
};

/**
 * What Realtime offers in the Runtime's catalog: one part, the Realtime model, on OpenAI's API,
 * whose settings are the Start's whole.
 */
const realtimeOffer: ExecutionOffer = {
  parts: [
    {
      part: "model",
      providers: [
        {
          provider: "openai",
          credential: openAiKeyName,
          settingsSchema: realtimeSettings.schema,
          recommended: realtimeSettings.recommended,
          languages: realtimeLanguages,
        },
      ],
    },
  ],
  settings: realtimeSettings,
  usage: realtimeUsageDeclarations,
  check: (start) => Result.map(readStart(start), () => realtimeCredentials),
};

/**
 * Realtime's entry: it offers the one design it supports, provider-led, the same whatever it
 * needs.
 */
const realtimeSelection: ExecutionSelection = {
  id: "realtime",
  name: "Realtime",
  capabilities: realtimeCapabilities,
  connections: [realtimeConnectionSetup],
  warnings: realtimeResultWarnings,
  offer: () => realtimeOffer,
};

/**
 * Realtime, as a Runtime's entry plugs it into the host: on OpenAI, or on the stand-in at OpenAI's
 * edge, which only a local build's entry gives as its driver (`worker/runtime.local.ts`) and which
 * needs OpenAI's key held all the same. A test gives the driver it scripts. The driver is built
 * once, in the Durable Object's scope.
 */
export function hostedRealtimeOn(
  options: Readonly<{ driver?: RealtimeDriverLayer }> = {},
): HostedExecution {
  return {
    selection: realtimeSelection,
    // OpenAI's call is created, and stored, before its Start is answered and kept.
    storesCalls: true,
    hosting: Effect.gen(function* () {
      const driver = Context.get(
        yield* Layer.build(options.driver ?? openAiRealtimeDriver()),
        RealtimeDriver,
      );

      const hosting = realtimeHost({
        background: yield* HostBackground,
        store: yield* RunStore,
        credentials: yield* HostCredentials,
        driver,
        gate: yield* HostGate,
        runtime: yield* Effect.context<never>(),
      });

      return (on) => on(hosting, realtimeDiagnostics);
    }),
  };
}
