/**
 * Realtime's drivers over the provider connections (`worker/providers/openaiRealtime/`):
 *
 * - the call driver creates the OpenAI call the browser joins, with the session the first view
 *   sets up under the Run's prepared settings, reports the call's identity as soon as OpenAI
 *   names it, and hangs the exact call up (`openaiRealtimeDriver.ts`);
 * - the side driver opens the call's side connection, retrying until the starting deadline
 *   before the Run is live (`sidebandAcquisition.ts`), sends Carry out's client
 *   events on it, and delivers each server event it carries, read by `driverMessages.ts`, in
 *   arrival order, after the host observes it: each frame is decoded once, and an
 *   observation that fails drops no event. Once it is open it never reconnects: a side
 *   connection lost while live, closing or ending is the call lost. An error event on it is
 *   delivered as it is (`side.error`), and the connection goes on delivering what it carries;
 *   its close, if one follows, is the call lost.
 *
 * Drivers decide nothing and never sequence. Their provider I/O is bounded by its own
 * deadlines: the call's creation by the Start's expiry, the side connection by the starting
 * deadline, the hang-up by its timeout.
 *
 * Piece: executions/realtime
 * Implements: none
 * I/O: the OpenAI Realtime call, its side connection and its hang-up.
 */
import { Effect, Option, Redacted } from "effect";
import {
  normalizeProviderRealtimeEvent,
  parseRealtimeEvent,
  type ParsedProviderEvent,
  type ProviderEventSummary,
} from "../../../providers/openaiRealtime/providerEvents.ts";
import {
  RealtimeDriver,
  type ProviderWebSocket,
} from "../../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import type {
  PreparedModelSession,
  RealtimeSessionSettings,
} from "../../../providers/openaiRealtime/preparedModelSession.ts";
import {
  acquireSideband,
  type ProviderOperationFailed,
} from "../../../providers/openaiRealtime/sidebandAcquisition.ts";
import type { RealtimeUsageModels } from "../../../providers/openaiRealtime/usage.ts";
import { sideMessageReader } from "./driverMessages.ts";
import type { ClientEvent, HangupStatus, RealtimeRaw, SessionConfig } from "./messages.ts";

/**
 * A provider failure's text, as `session.failed` tells it: the stage and the code, then
 * OpenAI's status and request id when it gave them.
 */
function failureText(failure: ProviderOperationFailed["failure"]): string {
  const status = failure.providerStatus === undefined ? "" : ` status=${failure.providerStatus}`;
  const requestId = failure.requestId === undefined ? "" : ` requestId=${failure.requestId}`;

  return `${failure.stage}:${failure.code}${status}${requestId}`;
}

/** OpenAI's answer to the browser's offer, and how to reach the call it created. */
type CallReply = Readonly<{
  callId: string;
  answerSdp: string;
  sessionLocation: string | null;
  upstreamRequestId: string | null;
}>;

/**
 * The call created, or why not: the failure's code, and its text as `session.failed` tells it
 * (`failureText`, or the code alone for a reply that names no call).
 */
export type CallCreation =
  | Readonly<{ ok: true; reply: CallReply }>
  | Readonly<{ ok: false; code: string; reason: string }>;

/** The session the call is created with: the first view's content under the prepared settings. */
export function callSession(
  runId: string,
  config: SessionConfig,
  settings: RealtimeSessionSettings,
): PreparedModelSession {
  const turns = config.turnDetection;

  return {
    runId,
    model: settings.model,
    instructions: { kind: "literal", text: config.instructions },
    operationalInstructions: "",
    reasoning: settings.reasoning,
    outputModalities: settings.outputModalities,
    tools: config.tools.map((tool) => ({ ...tool })),
    toolChoice: settings.toolChoice,
    maxOutputTokens: settings.maxOutputTokens,
    truncation: settings.truncation,
    inputAudio:
      turns === null
        ? settings.inputAudio
        : {
            ...settings.inputAudio,
            turnDetection: {
              type: turns.type,
              eagerness: turns.eagerness,
              createResponse: turns.create_response,
              interruptResponse: turns.interrupt_response,
            },
          },
    outputAudio: settings.outputAudio,
    include: settings.include,
    tracing: settings.tracing,
  };
}

/**
 * Creates the call for the browser's offer, bounded by `deadlineAt`. `identified` hears the
 * call's id as soon as OpenAI names it, even when the caller has stopped waiting.
 */
export function createCall(
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    sdp: string;
    session: PreparedModelSession;
    deadlineAt: number;
    identified: (callId: string) => void;
    retain: (task: Promise<void>) => void;
  }>,
): Effect.Effect<CallCreation, never, RealtimeDriver> {
  return Effect.gen(function* () {
    const driver = yield* RealtimeDriver;

    const outcome = yield* driver.createCall({
      apiKey: input.apiKey,
      sdp: input.sdp,
      session: input.session,
      deadlineAt: input.deadlineAt,
      onCallIdentified: (identity) => input.identified(identity.sessionId),
      retainCallIdentity: input.retain,
    });

    if (!outcome.ok)
      return {
        ok: false,
        code: outcome.failure.code,
        reason: failureText(outcome.failure),
      };
    const callId = outcome.value.sessionId;

    if (callId === null)
      return {
        ok: false,
        code: "provider_call_missing_call_id",
        reason: "provider_call_missing_call_id",
      };

    return {
      ok: true,
      reply: {
        callId,
        answerSdp: outcome.value.answerSdp,
        sessionLocation: outcome.value.sessionLocation,
        upstreamRequestId: outcome.value.upstreamRequestId,
      },
    };
  });
}

/**
 * Hangs the exact call of the Run `runId` up, bounded by `timeoutMs`; its answer is the call
 * driver's message. `runId` is null for a Run that nothing stored names any more.
 */
export function hangUpCall(
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    callId: string;
    runId: string | null;
    timeoutMs: number;
  }>,
): Effect.Effect<RealtimeRaw, never, RealtimeDriver> {
  return Effect.gen(function* () {
    const driver = yield* RealtimeDriver;
    const outcome = yield* driver.hangUp(input);

    if (outcome.ok) return hungUp("ok", false);
    const code = outcome.failure.code;

    if (code === "session_release_timed_out") return hungUp("uncertain", true);

    if (code === "session_release_uncertain") return hungUp("uncertain", false);

    return hungUp("failed", false);
  });
}

function hungUp(status: HangupStatus, timedOut: boolean): RealtimeRaw {
  return { type: "call.hung_up", status, timedOut };
}

/**
 * One server event's receipt, as the host observes it: its summary for the browser's event
 * stream, its type and compact payload for `realtime.provider_event_observed`, the tool calls it
 * carries, for `runtime.tool_call_handled`, and an OpenAI error's type and code, never its
 * free-text message, with whether the host records it as the Run's `provider_error` degradation:
 * every error but OpenAI's answers to Ending's steps (`normalizeProviderRealtimeEvent`).
 */
export type ProviderObservation = Readonly<{
  summary: ProviderEventSummary;
  type: string;
  payload: Readonly<Record<string, unknown>>;
  error: Readonly<{ type: string | null; code: string | null; degradation: boolean }> | null;
  toolCalls: readonly Readonly<{
    callId: string;
    responseId: string | null;
    argumentsBytes: number | null;
  }>[];
}>;

/** What the side driver hands back to its owner as the connection carries events. */
export type SideListener = Readonly<{
  /**
   * The connection, once open, before it delivers anything: the call connected comes next, and
   * the pass it leads to may already send on it.
   */
  opened: (side: SideConnection) => void;
  /** Each raw message, in arrival order. */
  deliver: (raw: RealtimeRaw) => void;
  /** Each server event's receipt, as the host observes it. */
  observe: (observation: ProviderObservation) => void;
  /**
   * The connection could not be opened, with the failure's text as `session.failed` tells it
   * (`failureText`); heard before the call lost is delivered.
   */
  refused: (reason: string) => void;
}>;

/** An open side connection: it sends client events and closes when its owner releases it. */
export type SideConnection = Readonly<{
  /** Sends one client event; false when the connection can no longer carry it. */
  send: (event: ClientEvent) => boolean;
  /** Closes the connection for good; it delivers nothing after this. */
  close: () => void;
}>;

/**
 * Opens the call's side connection, retrying until `retryDeadlineAt`. Once open, the listener
 * holds it first; it then delivers the call connected, then every server event it carries and
 * each error event it raises. An unexpected close is the call lost, and so is a connection that
 * could not be opened, whose failure the listener hears first. Interrupted, it stops trying;
 * `retain` hears the release of a socket whose upgrade arrives once no attempt takes it.
 */
export function openSide(
  input: Readonly<{
    apiKey: Redacted.Redacted<string>;
    callId: string;
    retryDeadlineAt: number;
    models: RealtimeUsageModels;
    listener: SideListener;
    retain: (task: Promise<void>) => void;
  }>,
): Effect.Effect<void, never, RealtimeDriver> {
  return acquireSideband({
    callId: input.callId,
    apiKey: input.apiKey,
    retryDeadlineAt: input.retryDeadlineAt,
    emit: () => undefined,
    retainAcquisition: input.retain,
  }).pipe(
    Effect.map((socket) => {
      input.listener.opened(attach(socket, input.models, input.listener));
      input.listener.deliver({ type: "call.connected", callId: input.callId });
    }),
    Effect.catchTag("ProviderOperationFailed", ({ failure }) =>
      Effect.sync(() => {
        input.listener.refused(failureText(failure));
        input.listener.deliver({ type: "call.lost" });
      }),
    ),
  );
}

function observationOf(
  normalized: ReturnType<typeof normalizeProviderRealtimeEvent>,
): ProviderObservation {
  return {
    summary: normalized.diagnosticSummary,
    type: normalized.type,
    payload: normalized.runtimeEventPayload,
    error:
      normalized.error === null
        ? null
        : {
            type: normalized.error.type ?? null,
            code: normalized.error.code ?? null,
            degradation: normalized.error.reportAsDegradation,
          },
    toolCalls: normalized.toolInvocations.flatMap((call) =>
      call.callId === undefined
        ? []
        : [
            {
              callId: call.callId,
              responseId: call.responseId ?? null,
              argumentsBytes:
                typeof call.arguments === "string"
                  ? new TextEncoder().encode(call.arguments).byteLength
                  : null,
            },
          ],
    ),
  };
}

/**
 * Hands the listener an event's receipt. The receipt is diagnostics: a defect in making or
 * observing it goes to the platform's log, and neither drops the event, which is delivered after
 * it, nor escapes the connection's message listener, where workerd would error the connection,
 * which would then deliver nothing more.
 */
function observe(listener: SideListener, event: ParsedProviderEvent): void {
  try {
    listener.observe(observationOf(normalizeProviderRealtimeEvent(event)));
  } catch (defect) {
    console.error("realtime.provider_event_observation_failed", defect);
  }
}

function attach(
  socket: ProviderWebSocket,
  models: RealtimeUsageModels,
  listener: SideListener,
): SideConnection {
  let released = false;
  let lost = false;
  const read = sideMessageReader(models);

  const lose = () => {
    if (released || lost) return;
    lost = true;
    listener.deliver({ type: "call.lost" });
  };

  socket.addEventListener("message", (event) => {
    if (released || lost) return;
    // The frame is decoded once; its receipt and Translate's message read the same event.
    const parsed = parseRealtimeEvent(event.data);
    observe(listener, parsed);
    const raw = read(parsed);

    if (Option.isSome(raw)) listener.deliver(raw.value);
  });
  socket.addEventListener("close", lose);
  socket.addEventListener("error", () => {
    if (released || lost) return;
    listener.deliver({ type: "side.error" });
  });

  return {
    send(event) {
      if (released || lost || socket.readyState !== 1) return false;

      try {
        socket.send(JSON.stringify(event));

        return true;
      } catch {
        return false;
      }
    },
    close() {
      if (released) return;
      released = true;

      try {
        socket.close(1000, "run_ended");
      } catch {
        // A socket that cannot close has nothing more to deliver.
      }
    },
  };
}
