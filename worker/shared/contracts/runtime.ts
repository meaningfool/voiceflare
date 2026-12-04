// Runtime's RPC interface (#1328): the operations Lab calls for its Starts and Runs. Lab binds
// Runtime and calls these methods; a binding grants every method Runtime serves, and a Start
// through them delivers to Lab. Runtime also forwards a Run's media WebSocket upgrade, which Lab
// sends over its binding, and answers the test tools' reads of a Run's state and diagnostics
// (worker/runtimeWorker.ts).
//
// The methods carry TypeScript types between owned Workers, with no schema. A refusal Runtime
// answers with a status and an error code crosses as `RuntimeRefused`, by its `_tag`, which the
// caller's Alchemy RPC stub revives; a call Runtime did not answer fails the caller's stub with
// `RpcCallError` (`RpcClient`). No deadline crosses a call: each caller bounds its wait itself.
// Runtime's methods are `worker/runtimeLabMethods.ts`.
import type { RpcCallError } from "@alchemy.run/cloudflare/Bridge";
import type { RpcErrorEnvelope } from "alchemy/Rpc";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { RuntimeEndReason } from "../runtimeControllerCallback.ts";
import type { ConversationCatalog, ConversationInputCheck } from "./conversationSelection.ts";
import type { RunStopAnswer } from "./runStop.ts";
import type { RuntimeConnectionExchange, RuntimeConnectionResult } from "./runtimeConnection.ts";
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

/** A Stop the participant's page asks for, with what the page observed when it stopped. */
export type RunStopRequest = Readonly<{
  endReason: RuntimeEndReason;
  source: "browser_request" | "browser_close";
  microphoneStoppedAt?: number;
  finalTurnFlush?: Readonly<Record<string, unknown>>;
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

/** Runtime's health, which Lab relays to its page. */
export type RuntimeHealth = Readonly<{ ok: true; service: string }>;

/**
 * What a Run's event stream is opened with, as the page's query names it: how long it may stay
 * open, and the session it belongs to. Runtime reads both as text and refuses what it cannot read.
 */
export type RunEventsQuery = Readonly<{ durationMs?: string; sessionId?: string }>;

type Answer<Value> = Effect.Effect<Value, RuntimeRefused>;

/** The operations on a Run that an application calls, and Runtime's health. */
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
   * A Run's live events as server-sent events, open until the Run ends, the requested duration
   * passes or the caller cancels the stream.
   */
  openRunEvents: (runId: string, query: RunEventsQuery) => Answer<ReadableStream<Uint8Array>>;
  /** Runtime's health. */
  checkHealth: () => Answer<RuntimeHealth>;
};

/**
 * Runtime's methods for Lab: its catalog, the check of a selection's input, and a Start that
 * delivers to Lab, beside the operations on a Run.
 */
export type LabRuntimeMethods = RunMethods & {
  /** The combinations Runtime declares, each with whether it can start now. */
  listConversationSelections: () => Answer<ConversationCatalog>;
  /** Check a selection's input and settings as a Start would; nothing starts. */
  checkConversationInput: (check: ConversationInputCheck) => Answer<null>;
  /** Start a Run that delivers to Lab; a refusal names its acceptance. */
  startLabRun: (start: RuntimeStartRequest) => Answer<RuntimeConnectionResult>;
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
 * Methods as a service binding carries them: each call answers a promise of what the callee's
 * bridge sent, its value or its typed failure's error envelope, which only the caller's RPC stub
 * decodes.
 */
export type RpcBinding<Methods> = {
  readonly [Name in keyof Methods]: Methods[Name] extends (
    ...args: infer Args
  ) => Effect.Effect<infer Value, unknown>
    ? (...args: Args) => Promise<Value | RpcErrorEnvelope>
    : never;
};

/**
 * Runtime's binding as Lab holds it: Lab's methods, which it calls through a stub, and `fetch`,
 * which forwards a Run's media WebSocket upgrade.
 */
export type LabRuntimeBinding = RpcBinding<LabRuntimeMethods> &
  Readonly<{ fetch(request: Request): Promise<Response> }>;
