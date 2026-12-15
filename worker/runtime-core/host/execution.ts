/**
 * What the host needs of each execution it serves, apart from the core: how a Start for it is
 * prepared and answered, how its drivers carry out Carry out's commands, and what of its
 * session reaches the outward contracts. The Run itself, its passes, its storage, its delivery
 * and its outward vocabulary are the same for every execution (`hostedRun.ts`); Realtime's part
 * is `executions/realtime.ts`.
 *
 * Piece: host
 * Implements: D9, D11
 * I/O: the drivers and requests each execution's part holds, as types.
 */
import type { Effect } from "effect";
import type { ConnectionPayload } from "../../shared/contracts/runtimeConnection.ts";
import {
  defaultRuntimeLanguage,
  type RuntimeLanguage,
  type RuntimeStartRequest,
} from "../../shared/contracts/runtimeStart.ts";
import type { StartupObservation } from "../../shared/contracts/startupDiagnostics.ts";
import { defaultInterruption, type Interruption } from "../executions/contract/interruption.ts";
import type { Execution } from "../executions/contract/performer.ts";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import type { Phase } from "../lifecycle/phases.ts";
import type { Act } from "../run/pass.ts";
import type { ExecutionDiagnostics, RecordedKind, RecordedPayload } from "./diagnosticCatalog.ts";
import type { SentCommand, UnclosedFragments } from "./hostDiagnostics.ts";
import type { RequestFailure } from "./errors.ts";
import type { LiveEventName } from "./outward.ts";
import type { StoredCall, StoredStart } from "./storedState.ts";

/**
 * The Run's interruption setting, which every execution reads from the same Start field: the
 * Start's, or not allowed when it names none (D9).
 */
export function interruptionOf(request: RuntimeStartRequest): Interruption {
  return request.interruption ?? defaultInterruption;
}

/**
 * The participant's language for the Run, which every execution reads from the same Start field
 * and hands its speech providers: the Start's, or English when it names none (D11).
 */
export function languageOf(request: RuntimeStartRequest): RuntimeLanguage {
  return request.language ?? defaultRuntimeLanguage;
}

/** A Start that failed: its code, and whether the Run was accepted before it failed. */
export type StartFailure = Readonly<{
  failure: RequestFailure;
  acceptance: "accepted" | "not_accepted" | "unresolved";
}>;

/** An execution that declares no diagnostic kind of its own. */
type NoOwnDiagnostics = Readonly<Record<never, never>>;

/**
 * What the Run gives its execution's part, which records the host's diagnostic kinds and those it
 * declares itself (`Own`).
 */
export type HostedContext<Raw, Own extends ExecutionDiagnostics = NoOwnDiagnostics> = Readonly<{
  /** Delivers a driver message to the inbox and runs the passes it leads to. */
  deliver(raw: Raw): Effect.Effect<void>;
  /** Queues a driver message for the passes already running, as from inside a pass's commands. */
  queue(raw: Raw): void;
  /**
   * Records one diagnostic of a kind the catalog declares, or one the execution declares itself
   * (`diagnosticCatalog.ts`).
   */
  record<Kind extends RecordedKind<Own>>(
    kind: Kind,
    at: number,
    payload: RecordedPayload<Own, Kind>,
  ): void;
  /** A browser event in its envelope: one of the live stream's declared events. */
  publish<Data extends object>(name: LiveEventName, at: number, data: Data): void;
  /**
   * A browser event of a command the pass's commands carried out, sent once that pass's own events
   * are, so that the opening's events follow the announcement of the Run's move to live (#1170);
   * at once outside a pass's commands.
   */
  publishAfterPass<Data extends object>(name: LiveEventName, at: number, data: Data): void;
  /** Records a startup stage as `runtime.startup`. */
  startup(observation: StartupObservation): Effect.Effect<void>;
  /** The Run's Lifecycle, once there is a Run. */
  lifecycle(): LifecycleState | null;
  /** Whether the Run's result froze: nothing of its session is needed any more. */
  completed(): boolean;
  /** A command of the procedure named went out at `at`, for the Run's summary (D13). */
  procedureCommand(procedure: string, at: number): void;
  /**
   * Records `runtime.live_degraded` for a failure the execution observed outside the
   * Run's events, such as an OpenAI error or an error event on the side connection, once per kind,
   * from the moment the execution connected, while the Run still waits for browser audio, through
   * live, closing and ending: a Realtime Run counts as live from its side connection's opening
   * (#1160).
   */
  degrade(named: Degradation, at: number): void;
}>;

/** A Start the execution prepared: its settings, as stored, and the execution they make. */
type PreparedStart<Raw, Command> = Readonly<{
  settings: StoredStart["settings"];
  execution: Execution<Raw, Command>;
}>;

/** How a created Run's Start is answered: its reply, its diagnostics and the Start kept. */
type Connected = Readonly<{
  reply: ConnectionPayload;
  diagnostics: ConnectionPayload;
  kept: StoredStart;
}>;

/**
 * How a `runtime.live_degraded` record names a failure: the degradation's kind, the
 * source it names (the Run controller, the provider, or an execution, by its own name, such as
 * `realtime_execution`), its error text and, for a provider's error, the provider's code.
 */
export type Degradation = Readonly<{
  kind: string;
  source: "runtime_controller" | "provider" | `${string}_execution`;
  errorText: string;
  code?: string;
}>;

/**
 * The provider message a driver message was read from, as a pass's record names it: the
 * provider's id for it, and whether it is a word-by-word fragment of a longer message.
 */
type ProviderMessage = Readonly<{ eventId: string | null; fragment: boolean }>;

/** What a tool call's provider said of it: the reply it came in, and its arguments' size. */
export type ToolCallSource = Readonly<{ responseId: string | null; bytes: number | null }>;

type ExecutionHost<Raw, Command> = Readonly<{
  /**
   * Refusals before any Run: the profile's and the selection's execution, the execution
   * settings, the connection input and the credentials, in that order.
   */
  prepare(request: RuntimeStartRequest): Effect.Effect<PreparedStart<Raw, Command>, StartFailure>;
  /** The execution a stored Start runs on. */
  executionOf(kept: StoredStart): Execution<Raw, Command>;
  /**
   * Once the Run was created and its first commands went out: whatever the execution needs
   * before the Start can be answered, and the answer.
   */
  connect(
    kept: StoredStart,
    request: RuntimeStartRequest,
    act: Act<Command>,
  ): Effect.Effect<Connected, StartFailure>;
  /**
   * A repeated exchange's answer, from the Start kept: the first answer's reply and diagnostics,
   * for a Start whose reply was lost; none while the first is not answered.
   */
  replay(
    kept: StoredStart,
  ): Readonly<{ reply: ConnectionPayload; diagnostics: ConnectionPayload }> | null;
  /** Carries out one of Carry out's commands. */
  command(sent: Command): Effect.Effect<void>;
  /**
   * The provider message a driver message was read from; null for one no provider message
   * carried, such as the call connecting.
   */
  providerMessage(raw: Raw): ProviderMessage | null;
  /**
   * The agent output whose first audio a driver message marks, by the id its execution gives it;
   * null for any other message. It is when the reply's audio truly begins, which the Run's turn
   * timing measures to (`turnTiming.ts`): not when the reply was created, before any audio.
   */
  firstAudioOutput(raw: Raw): string | null;
  /** One of Carry out's commands, as a pass's record lists it. */
  describe(sent: Command): SentCommand;
  /** The provider messages whose fragments arrived and which never closed, for the summary. */
  unclosedFragments(): readonly UnclosedFragments[];
  /** The session the browser's events name. */
  sessionId(): string | null;
  toolCall(callId: string): ToolCallSource | null;
  /**
   * The degradation for a provider failure the Run heard in `phase`: `code` is the failure's, or
   * null for a lost connection. Null where none is recorded for that failure.
   */
  degradation(code: string | null, phase: Phase): Degradation | null;
  /** The browser's media attachment request. */
  attach(request: Request): Effect.Effect<Response>;
  /** The Run's result froze, or its write latched: what remains of the session closes. */
  close: Effect.Effect<void>;
  /**
   * The Durable Object woke with this Run stored, at `lifecycle`: its session is gone, and only
   * the stored handle, or a call stored before it, still names it (R12).
   */
  restore(
    kept: StoredStart,
    handle: string | null,
    call: StoredCall | null,
    lifecycle: LifecycleState,
  ): Effect.Effect<void>;
  /** Releases a call created before its handle was stored, which only the stored call names. */
  releaseLate(call: StoredCall): Effect.Effect<void>;
}>;

/** An execution's part, made for one Run from what the Run gives it. */
export type ExecutionHosting<Raw, Command, Own extends ExecutionDiagnostics = NoOwnDiagnostics> = (
  context: HostedContext<Raw, Own>,
) => ExecutionHost<Raw, Command>;
