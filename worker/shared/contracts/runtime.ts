// Runtime's RPC interface (#1328): the operations its one bound application (1:1) calls for its
// Starts and Runs. The application binds Runtime and calls these methods; a binding grants every
// method Runtime serves, and a Start through them delivers to that application, the one Runtime's
// entry binds (worker/shared/contracts/application.ts). Runtime also forwards a Run's media
// WebSocket upgrade, which the application sends over its binding, and, where its entry exposes
// them, answers the test tools' reads of a Run's state and diagnostics (worker/runtimeWorker.ts).
//
// The methods carry TypeScript types between owned Workers, with no schema. A refusal Runtime
// answers with a status and an error code crosses as `RuntimeRefused`, by its `_tag`, which the
// caller's Alchemy RPC stub revives; a call Runtime did not answer fails the caller's stub with
// `RpcCallError` (`RpcClient`). No deadline crosses a call: each caller bounds its wait itself.
// Runtime's methods are `applicationRuntimeMethods` (`worker/runtimeRunMethods.ts`).
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { RuntimeStopEndReason } from "../runtimeControllerCallback.ts";
import type { ConversationCatalog, ConversationInputCheck } from "./conversationSelection.ts";
import type { RunStopAnswer } from "./runStop.ts";
import type {
  RuntimeConnectionExchange,
  RuntimeConnectionResult,
  RuntimeConnectionValidationRequest,
  RuntimeConnectionValidationResponse,
} from "./runtimeConnection.ts";
import type { RpcBinding } from "./rpcBinding.ts";
import type { RuntimeStartRequest } from "./runtimeStart.ts";

/** Whether Runtime accepted a Run: `unresolved` while a Start's outcome is still unknown. */
export type RunAcceptance = "accepted" | "not_accepted" | "unresolved";

/**
 * A refusal: the status Runtime answers for it and its error code, which the caller maps to the
 * same outcome as before. A refused connection exchange also names its Run, its exchange and its
 * acceptance, as Runtime answers them; a Runtime failure may carry its message as `detail`. A
 * refusal that names no error code carries its status alone. It crosses RPC by its `_tag`.
 */
export class RuntimeRefused extends Data.TaggedError("RuntimeRefused")<{
  readonly status: number;
  readonly error?: string;
  readonly detail?: string;
  readonly acceptance?: RunAcceptance;
  readonly runId?: string;
  readonly exchangeId?: string;
}> {}

/** A Stop the participant's page asks for: its end reason, and where it came from. */
export type RunStopRequest = Readonly<{
  endReason: RuntimeStopEndReason;
  source: "browser_request" | "browser_close";
}>;

export { runStopStatus, type RunStopAnswer } from "./runStop.ts";

/** Runtime's answer to a presence report, which the application relays to the page. */
export type RunPresenceAnswer = Readonly<{ accepted: boolean; state: unknown }>;

/** Runtime's acknowledgement of a required stop: `not_accepted` when it never accepted the Run. */
export type RequiredStopAcknowledgement = Readonly<{
  runId: string;
  accepted: true;
  acceptance: "accepted" | "not_accepted";
}>;

/** Runtime's health, which the application may relay. */
type RuntimeHealth = Readonly<{ ok: true; service: string }>;

/**
 * What a Run's event stream is opened with, as the page's query names it: how long it may stay
 * open, and the session it belongs to. Runtime reads both as text and refuses what it cannot read.
 */
export type RunEventsQuery = Readonly<{ durationMs?: string; sessionId?: string }>;

type Answer<Value> = Effect.Effect<Value, RuntimeRefused>;

/**
 * The operations on a Run that an application calls, and Runtime's health. Runtime keeps a settled
 * Run, a refused Start's record and a fence for its purge TTL, 7 days unless its entry says
 * otherwise (`purgeTtlMs` in `worker/runtimeHost.ts`), then deletes them: it answers for that run id
 * as for one no Start named, and only the application's `confirmRun` refuses a late Start. While a
 * deletion that failed waits to be tried again, it refuses every operation with 503,
 * `runtime_controller_purging`, a connection's with the acceptance `unresolved`.
 */
export type RunMethods = {
  /** Repeat a known Run's connection exchange, answered from its retained Start. */
  continueConnection: (
    runId: string,
    connection: RuntimeConnectionExchange,
  ) => Answer<RuntimeConnectionResult>;
  /** Stop a Run at the participant's request. */
  stopRun: (runId: string, stop: RunStopRequest) => Answer<RunStopAnswer>;
  /** Report whether the participant's media is still present. */
  reportPresence: (runId: string, mediaPresent: boolean) => Answer<RunPresenceAnswer>;
  /** Report that the participant's media is ready. */
  reportMediaReady: (runId: string) => Answer<Readonly<{ ok: true }>>;
  /** Stop a Run whose start the application decided failed; acknowledged even when never accepted. */
  stopFailedStart: (runId: string) => Answer<RequiredStopAcknowledgement>;
  /**
   * Whether Runtime accepted a Start whose answer the application did not get. With no Run
   * accepted for the run id, the answer is final: Runtime stores a fence, so no later Start for it
   * is accepted while the fence is kept, for the whole purge TTL from this answer, whatever the
   * object had scheduled before. A required stop of a Start never accepted (`stopFailedStart`)
   * stores the same fence.
   */
  resolveStartAcceptance: (runId: string) => Answer<"accepted" | "not_accepted">;
  /**
   * A Run's live events as server-sent events, open until the Run ends, the requested duration
   * passes or the caller cancels the stream.
   */
  openRunEvents: (runId: string, query: RunEventsQuery) => Answer<ReadableStream<Uint8Array>>;
  /** Runtime's health. */
  checkHealth: () => Answer<RuntimeHealth>;
};

/**
 * Runtime's methods for its application: its catalog, the check of a selection's input, the check
 * of a connection, and a Start, beside the operations on a Run.
 */
export type ApplicationRuntimeMethods = RunMethods & {
  /** The combinations Runtime declares, each with whether it can start now. */
  listConversationSelections: () => Answer<ConversationCatalog>;
  /** Check a selection's input and settings as a Start would; nothing starts. */
  checkConversationInput: (check: ConversationInputCheck) => Answer<null>;
  /**
   * Check a connection exchange before any Run: its profile must be one a declared execution
   * accepts and can start, and that profile's setup decodes its input and answers with its
   * fingerprint. Nothing starts.
   */
  checkConnection: (
    request: RuntimeConnectionValidationRequest,
  ) => Answer<RuntimeConnectionValidationResponse>;
  /**
   * Start a Run, named by its `runId`, that delivers to Runtime's one bound application; the
   * Start names no delivery target. A refusal names its acceptance.
   */
  startRun: (start: RuntimeStartRequest) => Answer<RuntimeConnectionResult>;
};

/**
 * Methods as a caller's Alchemy RPC stub answers them (`makeRpcStub`): each fails with
 * `RpcCallError` too, when the callee never answered, and a stream the callee returns arrives as
 * an Effect `Stream` of its bytes.
 */
export type RpcClient<Methods> = {
  readonly [Name in keyof Methods]: Methods[Name] extends (
    ...args: infer Args
  ) => Effect.Effect<infer Value, infer Failure>
    ? (
        ...args: Args
      ) => Effect.Effect<
        Value extends ReadableStream<Uint8Array> ? Stream.Stream<Uint8Array, unknown> : Value,
        Failure | RpcCallError
      >
    : never;
};

/**
 * Runtime's binding as its application holds it: Runtime's methods, which it calls through a stub,
 * and `fetch`, which forwards a Run's media WebSocket upgrade.
 */
export type RuntimeBinding = RpcBinding<ApplicationRuntimeMethods> &
  Readonly<{ fetch(request: Request): Promise<Response> }>;
