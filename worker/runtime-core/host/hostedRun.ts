/**
 * One Run as the host holds it, whatever its execution: the core in memory, its stored state in
 * the Durable Object, its execution's drivers (`execution.ts`) and the browser's event stream.
 * Every event, from the browser, a driver, the alarm or a restart, enters the core's inbox and is
 * handled one pass at a time.
 *
 * Each pass, its write, the alarm and the driver commands run as one synchronous step: the host
 * runs the pass, writes what it changed as one transaction, and only once that write has
 * committed adopts the pass's state and sends its commands. A write that throws latches:
 * nothing of that pass goes out, its state is not adopted, and the object is reset, so that its
 * next wake, by the alarm or a browser request, ends the Run from the last stored state through
 * the restart path as `runtime_failed`.
 *
 * A Durable Object that wakes with a Run in storage has lost the Run's memory: it handles a
 * restart first, which a fresh Performer answers from the stored execution handle. Stored state
 * that no longer decodes, the settings its Start stored as its execution reads them included, ends
 * the Run as `runtime_failed`, with a diagnostic naming the shape, its version and the reason; the
 * Run is never resumed. The Run's pinned envelope, or its Start when the envelope does not decode,
 * still names it (`namedBy`): its stored call is hung up, and its result goes to its delivery
 * target (`failedResult`), `lost` once the Run may have gone live, and `failed_to_start` when it
 * never got its call. A Run whose delivery had settled before is told of no more, and its call,
 * which ended with it, is not hung up again. An attempt of that result that fails with a defect
 * fails for now, so that it never stays in flight: it goes again until its cutoff, and then
 * settles. The stored failure seals the object for good: it answers as the ended Run, even when
 * neither row decodes, takes no Start and stores no fence.
 *
 * A Stop carries the end reason of the request that asked for it: `/complete` names it,
 * and an application's required stop gives `runtime_failed`; `runtime.ending` names each cause's
 * source. `/complete` before the Run is live changes nothing: the Run goes on to start or fails at
 * its starting bound. A required stop or an acceptance query for a Run never accepted here stores
 * a fence, so no later Start is accepted.
 *
 * The frozen result is delivered to whoever started the Run: each attempt the Lifecycle
 * records goes out after the pass's write, in the delivery contract's formats (`result.ts`,
 * `delivery.ts`), and its outcome comes back to the inbox naming the attempt. The object retains
 * each attempt, and the alarm waits for those in flight (`background.ts`), so a failed attempt is
 * caught and answered, and the alarm never throws for it: the Lifecycle's `DeliveryRetry` timer is
 * the only retry schedule. Each change of the transcript goes out as a live revision, best effort,
 * and so does the readiness callback; the object retains both. Every diagnostic is of a kind the
 * catalog declares (`diagnosticCatalog.ts`) and goes to the Run's log (`diagnosticLog.ts`), which is
 * told each time the Run settles (`flush`), and again after a record that follows its last
 * settlement, as a settled Run's restart or a failed Start's once its Run settled, and before its
 * object resets on a write that latched. No record holds text Runtime did not write: a failure is
 * named by Runtime's own codes, and a tool call by a tool the design declared, or `undeclared`. The
 * log opens with what ran (`run.started`), and each
 * pass has a record naming the provider message it handled, if any, the commands it sent and what it
 * filed in the Record; a pass that only took in a fragment of a provider message has none. A turn
 * decision the Design made in a pass goes to the log as `conversation.decision`, whether or not the
 * pass wrote anything; it is never stored. Diagnostics go to the Run's log alone: the
 * browser's event stream carries only the declared live events (`liveEventNames` in
 * `outward.ts`), and no application is told the startup stages. Each failure the `/connection`
 * operation answers, a refusal or a defect, is recorded as `runtime.start_failed`, under the run id
 * of the Start that failed when no Run was created (#1243).
 *
 * Once its result's delivery is no longer pending, the Run stores that it settled, in the
 * transaction of the pass that settled it (`PassWrite.settledAt`), or on its own for a failed Run
 * (`RunStore.markSettled`), so that no later life of its object tells of it again. It then has
 * nothing left to do (`idle`), and the host schedules the deletion of all the object stored
 * (`hostRun.ts`). The Run sets the alarm
 * through the host for that reason (`reconcile`), after its passes and its delivery's attempts.
 *
 * Piece: host
 * Implements: none
 * I/O: the Run's storage, alarm, delivery callbacks and browser event stream.
 */
import { Cause, Clock, Context, Data, Effect, Exit, Fiber, Layer, Result } from "effect";
import { decodeApplicationStartupDisposition } from "../../shared/contracts/applicationStartup.ts";
import {
  decodeRetainedDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import type { RuntimeConnectionResult } from "../../shared/contracts/runtimeConnection.ts";
import type { RuntimeStartRequest } from "../../shared/contracts/runtimeStart.ts";
import type { RuntimeTerminalResult } from "../../shared/contracts/runtimeTerminalResult.ts";
import type { StartupObservation } from "../../shared/contracts/startupDiagnostics.ts";
import type {
  ConversationPosition,
  ConversationTransitionEnd,
} from "../../shared/contracts/conversationRecords.ts";
import { untilDeadline } from "../../shared/deadline.ts";
import type { RuntimeStopEndReason } from "../../shared/runtimeControllerCallback.ts";
import { createRuntimeTranscriptSnapshot } from "../../shared/runtimeTranscriptSnapshot.ts";
import { sanitizeDiagnosticPayload, type DiagnosticData } from "../../shared/diagnosticPayload.ts";
import {
  closingOutputId,
  deliveryAttemptMs,
  deliveryLimitMs,
  retryWait,
  type LifecycleState,
} from "../lifecycle/lifecycle.ts";
import { inputContractOf } from "../catalog.ts";
import { beforeEnded, type Phase } from "../lifecycle/phases.ts";
import { nextDueAt } from "../run/clock.ts";
import type { OutsideEvent } from "../run/events.ts";
import { enqueue } from "../run/inbox.ts";
import { runNextPass, type Act, type PassResult, type Run } from "../run/pass.ts";
import type { RecordFact, RecordInput } from "../record/record.ts";
import { resumeAfterRestart } from "../run/start.ts";
import { RunAlarm } from "./alarm.ts";
import { HostBackground } from "./background.ts";
import {
  declaredRecord,
  type DiagnosticPayload,
  type ExecutionDiagnostics,
} from "./diagnosticCatalog.ts";
import type { FiledEntry } from "./hostDiagnostics.ts";
import { RunDiagnosticLog, type DiagnosticLogContext } from "./diagnosticLog.ts";
import {
  deliverResult,
  deliverSnapshot,
  type AttemptOutcome,
  type DeliveryFailureCode,
} from "./delivery.ts";
import {
  DeliveryRefused,
  RequestConflict,
  RequestInvalid,
  RunNotStarted,
  isDeliveryRefusal,
  unavailableReasonOf,
  type RequestFailure,
  type UnavailableReason,
} from "./errors.ts";
import type { Degradation, ExecutionHosting, HostedContext, StartFailure } from "./execution.ts";
import {
  completion,
  controllerState,
  conversationState,
  endingPayload,
  failedCompletion,
  failedControllerState,
  failedEndingPayload,
  conversationPosition,
  hasBegunEnding,
  type Completion,
  type ControllerState,
  type LiveEventName,
} from "./outward.ts";
import { emptyLedger, ledgerOf, nextLedger, terminalResult, transcriptTurns } from "./result.ts";
import {
  HostCatalog,
  HostCredentials,
  HostDelivery,
  HostPlatform,
  HostRetention,
} from "./services.ts";
import { namedBy, RunStore, type Loaded, type RunStoreService } from "./store.ts";
import { conversationTransition } from "./conversationTransition.ts";
import { speechIgnoredBy } from "./ignoredSpeech.ts";
import { createRunSummary } from "./runSummary.ts";
import {
  defaultStoredCodecs,
  envelopeOf,
  type StoredDiagnosticsContext,
  type StoredEnvelope,
  type StoredFailure,
  type StoredStart,
} from "./storedState.ts";

/** A storage write threw: a pass's latches. */
class WriteFailed extends Data.TaggedError("WriteFailed")<{ readonly cause: unknown }> {}

/**
 * The execution a stored Start runs on could not be made from it: the settings it stored no longer
 * decode as its execution reads them.
 */
class SettingsUndecodable extends Data.TaggedError("SettingsUndecodable")<{
  readonly reason: string;
}> {}

/** The delivery host's authorization of the Start's target did not succeed. */
class AuthorizationFailed extends Data.TaggedError("AuthorizationFailed")<{
  readonly cause: unknown;
}> {}

/** A browser event's envelope: the event's name, when it was observed, the Run and its session. */
type BrowserEventEnvelope = {
  event: string;
  observedAt: string;
  runId?: string;
  sessionId?: string;
};

/** One browser event, in its envelope. */
type BrowserEvent = Readonly<{ name: string; payload: BrowserEventEnvelope }>;

/**
 * Whether the Run counts as live for a degradation: while live, closing or ending.
 */
function degradable(phase: Phase): boolean {
  return phase === "live" || phase === "closing" || phase === "ending";
}

/** Whether the Run's terminal delivery settled: delivered, refused for good or out of time. */
function deliverySettled({ delivery }: LifecycleState): boolean {
  return delivery !== null && delivery.status !== "pending";
}

/** Whether two positions name the same place: the same live step, or the same closing. */
function samePosition(left: ConversationPosition | null, right: ConversationPosition | null) {
  return JSON.stringify(left) === JSON.stringify(right);
}

type ClosingLimitation = DiagnosticPayload<"conversation.closing_assessment">["warnings"][number];

/** The closing limitations a conversation's closing assessment keeps. */
const closingLimitations: readonly ClosingLimitation[] = [
  "agent_output_not_fully_delivered",
  "closing_response_failed",
  "closing_cutoff_exhausted",
  "closing_recovery_uncertain",
  "closing_interrupted",
];

function isClosingLimitation(warning: string): warning is ClosingLimitation {
  return closingLimitations.some((limitation) => limitation === warning);
}

/** What a Stop answers, as `/complete` does. */
export type StopAnswer = Readonly<{
  accepted: boolean;
  ending: boolean;
  idempotent: boolean;
  conflict: boolean;
  state: ControllerState | null;
  completion?: Completion;
}>;

/**
 * A failure the `/connection` operation answered, which the Run records as
 * `runtime.start_failed`: the code and status answered, whether it was a refusal or a defect, the
 * acceptance answered, and a defect's message.
 */
export type ConnectionFailure = Readonly<{
  runId: string;
  exchangeId: string;
  /** The Start answered, or null for a repeated exchange or a Start that did not parse. */
  start: RuntimeStartRequest | null;
  error: string;
  status: number;
  failure: "refusal" | "defect";
  /** The acceptance answered; a defect's answer names none. */
  acceptance: StartFailure["acceptance"] | null;
  /**
   * Why an application gave its authorization no answer, in Runtime's own codes; any other
   * failure's code says all a record may, a defect's included, whose own words never reach it.
   */
  message: UnavailableReason | null;
}>;

/**
 * Whom a record belongs to: the Run, or a Start that failed before its Run was created. The
 * conversation is null for a Run whose Start no longer decodes: its envelope does not name it.
 */
type RecordOwner = Readonly<{
  runId: string;
  executionId: string;
  conversationId: string | null;
}>;

/** The host's services one Run uses, whatever its execution. */
type HostedServices = Readonly<{
  ctx: HostPlatform["Service"]["ctx"];
  store: RunStoreService;
  alarm: RunAlarm["Service"];
  background: HostBackground["Service"];
  diagnosticLog: RunDiagnosticLog["Service"];
  catalog: HostCatalog["Service"];
  delivery: HostDelivery["Service"];
  credentials: HostCredentials["Service"];
  /** How long the object keeps a fence once it stored it (`HostRetention`). */
  purgeTtlMs: HostRetention["Service"]["purgeTtlMs"];
}>;

export type HostedRun = Readonly<{
  /** Whether a Start created the Run here, or a restart found it. */
  started(): boolean;
  /**
   * Whether nothing is left to do here: no Run was created, or the one that was has ended or failed
   * and its result's delivery is no longer pending.
   */
  idle(): boolean;
  /** When the Run next needs the alarm: its earliest timer, or a failed Run's delivery; or null. */
  dueAt(): number | null;
  /** The Durable Object woke with this Run in storage: it restarted. */
  restore(loaded: Exclude<Loaded, { kind: "empty" }>): Effect.Effect<void>;
  start(request: HostedStartRequest): Effect.Effect<RuntimeConnectionResult, StartFailure>;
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
  attach(runId: string, request: Request): Effect.Effect<Response, RequestFailure>;
  requiredStop(
    runId: string,
  ): Effect.Effect<Readonly<{ acceptance: "accepted" | "not_accepted" }>, RequestConflict>;
  acceptance(runId: string): Effect.Effect<"accepted" | "not_accepted", RequestConflict>;
  wake: Effect.Effect<void>;
  state(runId: string | null): Effect.Effect<ControllerState | null, RequestFailure>;
  events(
    runId: string,
    sessionId: string | null,
    durationMs: number,
  ): Effect.Effect<ReadableStream<Uint8Array>, RequestFailure>;
  /**
   * Records a failure `/connection` answered as `runtime.start_failed`, under the Start's run id
   * when it failed before its Run was created.
   */
  connectionFailed(failed: ConnectionFailure): Effect.Effect<void>;
}>;

/** How long readiness waits for the application's receipt. */
const readinessBoundMs = 4_000;

/** The diagnostics context's fields, in the order the Start contract declares them. */
const diagnosticsContextFields = [
  "surface",
  "environment",
  "appResourceKind",
  "appResourceId",
] as const;

/** The Start's diagnostics context as the Run keeps it: each field the Start named (#1156). */
function diagnosticsContextOf(request: RuntimeStartRequest): StoredDiagnosticsContext {
  const context: Partial<Record<(typeof diagnosticsContextFields)[number], string>> = {};

  for (const field of diagnosticsContextFields) {
    const value = request.diagnosticsContext?.[field];

    if (value !== undefined) context[field] = value;
  }

  return context;
}

/** The bound on one record's payload, in bytes of its JSON. */
const payloadBytes = 4_000;

/**
 * A record's payload as the log takes it: the whole payload, context included, goes through
 * the sanitizer (`sanitizeDiagnosticPayload`: every string's whitespace collapsed
 * and cut at 500 characters, arrays cut at 8 items, sensitive fields such as `text`, `transcript`
 * or `instructions` dropped), and a payload whose JSON still exceeds 4,000 bytes is replaced by
 * `{ diagnosticOmitted: true, reason: "payload_size" }`.
 */
function keptPayload<Payload>(payload: Payload): DiagnosticData {
  const sanitized = sanitizeDiagnosticPayload(payload);

  return new TextEncoder().encode(JSON.stringify(sanitized)).byteLength > payloadBytes
    ? { diagnosticOmitted: true, reason: "payload_size" }
    : sanitized;
}

/**
 * `runtime.start_failed`'s payload for a failure `/connection` answered, at the first startup stage
 * not reached, with the acceptance it answered or, for a defect, the one the Run's state gives.
 */
function startFailedPayload(
  answered: ConnectionFailure,
  acceptance: StartFailure["acceptance"],
  stage: string,
): DiagnosticPayload<"runtime.start_failed"> {
  const payload: DiagnosticPayload<"runtime.start_failed"> = {
    source: "runtime_controller",
    runId: answered.runId,
    operation: "connection",
    exchangeId: answered.exchangeId,
    error: answered.error,
    status: answered.status,
    failure: answered.failure,
    acceptance: answered.acceptance ?? acceptance,
    stage,
  };

  // An unanswered authorization's record names why, in Runtime's codes.
  return answered.message === null ? payload : { ...payload, message: answered.message };
}

/** The SQLite result code a storage failure's message names, such as `SQLITE_FULL`. */
const sqliteResultCode = /\bSQLITE_([A-Z_]{1,40})\b/u;

/**
 * A storage write's failure as `run.write_failed` names it: the SQLite result code its message
 * names, as `sqlite_full`, else `storage_write_failed`. The message itself is never kept: it may
 * echo what the write held (#230).
 */
function writeFailureOf(message: string): string {
  const named = sqliteResultCode.exec(message)?.[1];

  return named === undefined ? "storage_write_failed" : `sqlite_${named.toLowerCase()}`;
}

/** The name a tool call's record gives a tool the Run's design never declared (#230). */
const undeclaredTool = "undeclared";

/** The id a fact filed in the Record names, if it names one. */
function factId(fact: RecordFact): string | null {
  switch (fact.kind) {
    case "participant_commit":
    case "participant_text":
    case "final_input":
      return fact.commitId;
    case "agent_words":
    case "agent_text":
      return fact.outputId;
    case "tool_call":
      return fact.callId;
    case "usage":
    case "restart":
      return null;
  }
}

/** What a pass filed in the Record, by kind and id, without any text. */
function filedOf(change: RecordInput | null): FiledEntry[] {
  if (change === null) return [];
  const filed: FiledEntry[] = [];

  if (change.fact !== null) filed.push({ kind: change.fact.kind, id: factId(change.fact) });

  for (const cut of change.cut) filed.push({ kind: "cut", id: cut.outputId });

  for (const warning of change.warnings) filed.push({ kind: "warning", id: warning });

  if (change.diagnostic !== null) filed.push({ kind: "design_fault", id: change.diagnostic.stage });

  if (change.ended !== null) filed.push({ kind: "ended", id: change.ended.reason });

  return filed;
}

/** The SHA-256 of a text, in hexadecimal: the text's fingerprint, never the text. */
const fingerprintOf = (text: string) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (digest) =>
      `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
  );

/**
 * What became of a tool call, in `runtime.tool_call_handled`'s terms (`hostDiagnostics.ts`):
 * heard by the conversation, it moved it when its position changed, to another step or into the
 * closing, else it kept its position; a tool the call's reply was not offered was not accepted; a
 * call from a cut reply belongs to an earlier step; and outside the live conversation it was not
 * interpreted.
 */
function toolOutcome(
  disposition: "to_design" | "not_offered" | "cut_output" | "not_live",
  before: ConversationPosition | null,
  after: ConversationPosition | null,
) {
  switch (disposition) {
    case "to_design":
      return !samePosition(before, after)
        ? { outcome: "transitioned" as const, to: after }
        : { outcome: "ignored" as const, reason: "no_transition" as const };
    case "not_offered":
      return { outcome: "ignored" as const, reason: "not_accepted" as const };
    case "cut_output":
      return { outcome: "ignored" as const, reason: "out_of_scope" as const };
    case "not_live":
      return { outcome: "ignored" as const, reason: "not_interpreted" as const };
  }
}

/**
 * The result of a Run ended because its stored state no longer decodes, as what names it
 * (`namedBy`) and its stored call tell it: ended when its failure was stored, with the Runtime
 * version that accepted it, and its usage incomplete, since its Record is not read. A row of its
 * state did not decode, so it can vouch neither for its going live nor for a transcript: its result
 * carries neither. A Run on an execution that stores its call, with none stored, never got its
 * provider call, so it never went live: it failed to start. Any other may have gone live
 * (`maybeLive`), one whose call row does not decode or whose execution stores no call included:
 * Runtime lost it, and whether it went live and what was said are unknown. A receiver files both
 * as `runtime_failed` (Lab's `persistLabTerminalResult`). The stored call is never removed, so the
 * same failure always makes the same result, and a receiver that stored it finds a repeat
 * unchanged.
 */
function failedResult(
  named: StoredEnvelope,
  failure: StoredFailure,
  maybeLive: boolean,
): RuntimeTerminalResult {
  return {
    runId: named.runId,
    outcome: maybeLive ? "lost" : "failed_to_start",
    endedAt: failure.at,
    runtimeUsage: { completeness: "incomplete", observations: [] },
    runtimeVersion: named.workerVersion,
  };
}

/** The kinds of a host that records no execution's own, as while no Run is hosted. */
const noOwnDiagnostics = {};

/** The refusal of a request a failed Run cannot take, such as a Start: it was accepted, and ended. */
const runFailed = () => new RequestConflict({ code: "runtime_controller_run_failed" });

/**
 * Sets the object's alarm at the time the Run next needs it, or null for none, once the host
 * scheduled the purge of an object left idle (`hostRun.ts`).
 */
type Reconcile = (timer: number | null) => Effect.Effect<void>;

/**
 * Makes each Run the host holds, on the execution its Start or its stored Start chose: a Start
 * refused before its Run was created leaves room for another in the same object.
 */
export class HostedRuns extends Context.Service<
  HostedRuns,
  Readonly<{
    /**
     * How the host, which sets the Run's alarm with `reconcile`, makes a Run on an execution, which
     * stores its provider calls or not (`HostedExecution.storesCalls`).
     */
    on(
      reconcile: Reconcile,
      storesCalls: boolean,
    ): <Raw, Command, Own extends ExecutionDiagnostics>(
      hosting: ExecutionHosting<Raw, Command, Own>,
      diagnostics: Own,
    ) => Effect.Effect<HostedRun>;
    /**
     * Records a failure `/connection` answered while the object holds no Run and reads nothing of
     * its storage, as while it is purging (`hostRun.ts`): `runtime.start_failed` goes to the Run's
     * log under the Start's run id, the log is asked to write nothing, and nothing is stored or
     * scheduled for it.
     */
    refusedWhilePurging(answered: ConnectionFailure): Effect.Effect<void>;
  }>
>()("runtime-core/host/HostedRuns") {
  static readonly make = Effect.gen(function* () {
    const services: HostedServices = {
      ctx: (yield* HostPlatform).ctx,
      store: yield* RunStore,
      alarm: yield* RunAlarm,
      background: yield* HostBackground,
      diagnosticLog: yield* RunDiagnosticLog,
      catalog: yield* HostCatalog,
      delivery: yield* HostDelivery,
      credentials: yield* HostCredentials,
      purgeTtlMs: (yield* HostRetention).purgeTtlMs,
    };

    return HostedRuns.of({
      on: (reconcile, storesCalls) => (hosting, diagnostics) =>
        runOn(services, reconcile, storesCalls, hosting, diagnostics),
      refusedWhilePurging: (answered) =>
        Effect.gen(function* () {
          // A repeated exchange names no Start to record it under.
          if (answered.start === null) return;
          const { execution, conversation } = answered.start.selection;
          const payload = startFailedPayload(answered, "not_accepted", "runtimeAccepted");

          services.diagnosticLog.record({
            runId: answered.runId,
            at: yield* Clock.currentTimeMillis,
            kind: "runtime.start_failed",
            ...declaredRecord("runtime.start_failed", payload, noOwnDiagnostics),
            payload: keptPayload(payload),
            context: {
              executionId: execution.id,
              conversationId: conversation.id,
              workerVersion: services.credentials.workerVersion,
            },
          });
        }),
    });
  });

  static readonly layer = Layer.effect(HostedRuns, HostedRuns.make);
}

/** One Run on the execution `hosting` serves, which records its own diagnostic kinds (`own`). */
function runOn<Raw, Command, Own extends ExecutionDiagnostics>(
  services: HostedServices,
  reconcile: Reconcile,
  storesCalls: boolean,
  hosting: ExecutionHosting<Raw, Command, Own>,
  own: Own,
): Effect.Effect<HostedRun> {
  return Effect.gen(function* () {
    const {
      ctx,
      store,
      alarm,
      background,
      diagnosticLog,
      catalog,
      delivery,
      credentials,
      purgeTtlMs,
    } = services;

    const runtime = yield* Effect.context<never>();

    // In memory only: lost with the Durable Object, which is what a restart is.
    let start: StoredStart | null = null;
    /**
     * What names the Run here, from its creation or its restart on: a failed Run's Start may not
     * decode, and null for one whose envelope does not either.
     */
    let named: StoredEnvelope | null = null;
    let run: Run<Raw, Command> | null = null;
    let failed: StoredFailure | null = null;
    /** Whether the failed Run may have gone live: its result is then `lost` (`failedResult`). */
    let failedMaybeLive = false;
    /** A Start that failed before its Run was created, whose failure is recorded under it. */
    let refused: RecordOwner | null = null;
    let latched = false;
    let draining = false;
    const pending: Raw[] = [];
    const events: BrowserEvent[] = [];

    /** The open event streams: each hears every new event, and the end of the Run. */
    const listeners = new Set<
      Readonly<{ write: (event: BrowserEvent) => void; end: () => void }>
    >();

    let terminal = false;
    /**
     * The browser events the execution's part publishes after the pass while that pass's commands
     * go out (`publishAfterPass`), sent once the pass's own events are; null outside a pass's
     * commands.
     */
    let held: (() => void)[] | null = null;
    let lastConversation: string | null = null;
    let endingPublished = false;
    let completedPublished = false;

    /** The transcript's revision and transcribed commits, as `result.ts` tells them. */
    let ledger = emptyLedger;
    /** The source the last Stop's request named, for `runtime.ending`. */
    let stopSource: string | null = null;
    let presenceSeen = false;
    let lastDeliveryError: DeliveryFailureCode | null = null;
    /**
     * The delivery of a failed Run's result (`failedResult`), which no Lifecycle schedules: `due`
     * when an attempt should go out, `sending` while one does, `settled` once one delivered it,
     * was refused for good or ran out of time, and `none` for a Run with nothing to deliver so.
     */
    let failedDelivery: "none" | "due" | "sending" | "settled" = "none";
    /**
     * When the alarm wakes for that delivery: at its retry, and while an attempt is out at the
     * delivery's cutoff, so that an attempt lost with the object is settled once it wakes; null
     * once nothing is left to deliver.
     */
    let failedDueAt: number | null = null;
    let failedAttempts = 0;
    /** What the Run cost in saves, recorded once its result froze. */
    const summary = createRunSummary();
    /**
     * The tools the Run's design declared, in any view it gave so far: a tool call's record names
     * one of these, and calls any other name the model wrote `undeclared` (#230).
     */
    const declaredTools = new Set<string>();

    /** Takes in the tools the view of `current` offers. */
    const declaredBy = (current: Run<Raw, Command>) => {
      for (const tool of current.memory.design?.view.tools ?? []) declaredTools.add(tool.name);
    };

    const now = Clock.currentTimeMillis;

    /** Whom the records belong to: the Run, else a Start that failed before creating it. */
    const owner = (): RecordOwner | null =>
      named === null
        ? refused
        : {
            runId: named.runId,
            executionId: named.executionId,
            conversationId: start?.selection.conversation.id ?? null,
          };

    /** What the records of `owned` are about, for the log. */
    const contextOf = (owned: RecordOwner | null): DiagnosticLogContext => ({
      executionId: owned?.executionId ?? null,
      conversationId: owned?.conversationId ?? null,
      workerVersion: credentials.workerVersion,
    });

    // The host's kinds and the execution's own, each with the payload its declaration types. The
    // log takes each with what its declaration says of it. Nothing else sees it: the event stream
    // carries live events only. A failed Run that nothing names any more still owns its records, its
    // failure's first, which carry no run id.
    const record: HostedContext<Raw, Own>["record"] = (kind, observedAt, payload) => {
      const owned = owner();

      if (owned === null && failed === null) return;

      diagnosticLog.record({
        runId: owned?.runId ?? null,
        at: observedAt,
        kind,
        ...declaredRecord(kind, payload, own),
        payload: keptPayload(payload),
        context: contextOf(owned),
      });
    };

    const publish = <Data extends object>(name: LiveEventName, at: number, data: Data) => {
      const envelope: BrowserEventEnvelope = {
        event: name,
        // oxlint-disable-next-line effecttsgo/global-date -- Formats a time already read from the Clock; it reads no time.
        observedAt: new Date(at).toISOString(),
      };

      if (named !== null) envelope.runId = named.runId;
      const sessionId = execution.sessionId();

      if (sessionId !== null) envelope.sessionId = sessionId;
      const event: BrowserEvent = {
        name,
        payload: { ...envelope, ...data },
      };
      events.push(event);

      for (const listener of listeners) listener.write(event);
    };

    const finishStream = () => {
      terminal = true;

      for (const listener of listeners) listener.end();
    };

    // Driver I/O: forked by the execution's part, bounded by its own deadlines; its answers come
    // back to the inbox.

    const deliver = (raw: Raw): Effect.Effect<void> =>
      Effect.suspend(() => {
        pending.push(raw);

        return drain;
      });

    /** A startup stage, recorded in the Run's log; no application is told it. */
    const startup = (observation: StartupObservation) =>
      Effect.sync(() => record("runtime.startup", observation.at, observation));

    const context: HostedContext<Raw, Own> = {
      deliver,
      queue: (raw) => {
        pending.push(raw);
      },
      record,
      publish,
      publishAfterPass: (name, at, data) => {
        if (held === null) publish(name, at, data);
        else held.push(() => publish(name, at, data));
      },
      startup,
      lifecycle: () => run?.stored.lifecycle ?? null,
      completed: () => completedPublished,
      procedureCommand: (procedure, at) =>
        summary.procedureCommand(procedure, at, store.saved().saves),
      degrade: (named, at) => {
        const lifecycle = run?.stored.lifecycle;

        if (lifecycle === undefined) return;
        // A Realtime Run counts as live for a degradation once its side connection opens, before
        // the browser's audio is ready; the core goes live only once both are in, so what
        // the execution observes counts from its connection on.
        const connected = lifecycle.phase === "starting" && lifecycle.readiness.execution;

        if (connected || degradable(lifecycle.phase)) liveDegraded(named, at);
      },
    };

    const execution = hosting(context);

    const stepLabel = () => run?.memory.design?.view.stepLabel ?? null;

    /** When the Run next needs the alarm; a failed Run has no clock, only its delivery's time. */
    const dueAt = () =>
      run === null ? failedDueAt : nextDueAt(run.memory.clock, run.stored.lifecycle.timers);

    /**
     * Whether nothing is left to do here: no Run was created, or the one that was has ended or
     * failed and its result's delivery is no longer pending.
     */
    const idle = () => {
      if (latched) return false;

      if (run !== null) return deliverySettled(run.stored.lifecycle);

      return failed === null
        ? start === null
        : failedDelivery === "none" || failedDelivery === "settled";
    };

    /**
     * The Run's state. A failed Run that nothing names any more is the Run `asked` names: each
     * object holds the one Run of its run id, which ended when its failure was stored.
     */
    const stateOf = (asked: string | null): ControllerState | null => {
      if (named === null)
        return failed === null || asked === null ? null : failedControllerState(asked, failed.at);

      if (run === null) return failedControllerState(named.runId, named.createdAt);

      return controllerState({
        runId: named.runId,
        createdAt: named.createdAt,
        sessionId: execution.sessionId(),
        lifecycle: run.stored.lifecycle,
        stepLabel: stepLabel(),
        result: run.stored.record.result,
      });
    };

    /**
     * The first startup stage the Run does not show as reached, as `runtime.start_failed` names
     * it: `runtimeAccepted` with no Run, then
     * `providerCreated` until the execution names its session, `liveAt` until the Run went live.
     */
    const unreachedStage = () => {
      if (start === null || run === null) return "runtimeAccepted";

      if (execution.sessionId() === null) return "providerCreated";

      return run.stored.lifecycle.liveAt === null ? "liveAt" : "connectionReplyReceived";
    };

    /**
     * The Run a request names: this object's, which a failed Run that nothing names any more is,
     * whatever its run id, since only its own run id reaches the object.
     */
    const requireRun = (runId: string) =>
      Effect.gen(function* () {
        if (named === null) {
          if (failed !== null) return;

          return yield* new RunNotStarted({ code: "runtime_controller_not_started" });
        }

        if (named.runId !== runId)
          return yield* new RequestConflict({ code: "runtime_controller_run_mismatch" });
      });

    const act = (done: Act<Command>) =>
      Effect.gen(function* () {
        for (const sent of done.commands) yield* execution.command(sent);
        const attempt = run?.stored.lifecycle.delivery?.attempts;

        if (done.deliver !== null && attempt !== undefined)
          yield* background.awaited(deliverAttempt(attempt));
      });

    // Delivery.

    const targetOf = (kept: Pick<StoredEnvelope, "deliveryTarget">) =>
      kept.deliveryTarget === null
        ? null
        : decodeRetainedDeliveryTarget(JSON.stringify(kept.deliveryTarget));

    const snapshotOf = (record_: Run<Raw, Command>["stored"]["record"], revision_: number) =>
      Effect.promise(() =>
        createRuntimeTranscriptSnapshot(revision_, { turns: transcriptTurns(record_) }),
      );

    /** One attempt, recorded by the pass before it goes out; its outcome names it. */
    const deliverAttempt = (attempt: number) =>
      Effect.gen(function* () {
        const kept = start;
        const current = run;
        const delivery_ = current?.stored.lifecycle.delivery;

        if (kept === null || current === null || delivery_ === null || delivery_ === undefined)
          return;
        const { lifecycle, record: frozen } = current.stored;
        const snapshot = yield* snapshotOf(frozen, ledger.revision);

        const result = terminalResult(
          kept.runId,
          lifecycle,
          frozen,
          { revision: snapshot.revision, digest: snapshot.digest, turnCount: snapshot.turnCount },
          kept.workerVersion,
        );

        if (result === null) return;
        const at = yield* now;

        const outcome: AttemptOutcome = yield* deliverResult(
          delivery,
          {
            runId: kept.runId,
            target: targetOf(kept),
            snapshot: lifecycle.liveAt === null ? null : snapshot,
            result,
          },
          Math.min(at + deliveryAttemptMs, delivery_.frozenAt + deliveryLimitMs),
        );

        lastDeliveryError = outcome.error;

        if (outcome.outcome === "permanent_refusal")
          record("runtime.publication_blocked", yield* now, {
            disposition: "blocked_nonretryable_callback",
            error: outcome.error,
            source: "runtime_controller",
          });
        yield* send({
          source: "runtime",
          kind: "delivery_outcome",
          attempt,
          outcome: outcome.outcome,
        });
      });

    /** A live transcript revision, best effort: its outcome changes nothing. */
    const deliverRevision = (record_: Run<Raw, Command>["stored"]["record"], revision_: number) =>
      Effect.gen(function* () {
        const kept = start;

        if (kept === null || kept.deliveryTarget === null) return;
        const snapshot = yield* snapshotOf(record_, revision_);
        const at = yield* now;
        yield* deliverSnapshot(
          delivery,
          kept.runId,
          targetOf(kept),
          snapshot,
          at + deliveryAttemptMs,
        );
      });

    /** The degradation kinds already recorded: each is recorded once per Run. */
    const degraded = new Set<string>();

    /**
     * A failure as `runtime.live_degraded` names it, once per kind. Its callers record it only
     * while the Run counts as live (`degradable`). Its text is kept as every record's payload is
     * (`diagnostics.ts`).
     */
    const liveDegraded = (named: Degradation, at: number) => {
      if (degraded.has(named.kind)) return;
      degraded.add(named.kind);
      const failure = { source: named.source, errorText: named.errorText };

      const payload =
        named.code === undefined
          ? { ...failure, degradationKind: named.kind }
          : { ...failure, code: named.code, degradationKind: named.kind };

      const sessionId = execution.sessionId();
      record("runtime.live_degraded", at, sessionId === null ? payload : { ...payload, sessionId });
    };

    /**
     * A provider failure the Run heard, as its execution names it (`degradation`): never the
     * failure of a closing that says a farewell, which the closing assessment reports itself
     * (#1154).
     */
    const degrade = (code: string | null, was: LifecycleState, at: number) => {
      const farewell = was.phase === "closing" && was.finalOutput?.outputId === closingOutputId;
      const named = farewell ? null : execution.degradation(code, was.phase);

      if (named !== null && degradable(was.phase)) liveDegraded(named, at);
    };

    const transition = (from: ConversationPosition, to: ConversationTransitionEnd, at: number) =>
      record("conversation.transition", at, { from, to });

    // The pass loop.

    const passes = (
      before: Run<Raw, Command>,
      result: PassResult<Raw, Command>,
      at: number,
      revisionChanged: boolean,
    ) =>
      Effect.gen(function* () {
        const lifecycle = result.run.stored.lifecycle;
        const was = before.stored.lifecycle;

        if (result.report.event === "execution_connected" && was.phase === "starting") {
          publish("session.connected", at, {});
          yield* startup({ stage: "sessionConnected", at });
        }

        const stepBefore = before.memory.design?.view.stepLabel ?? null;
        // From the Lifecycle's phases, whichever event moved them (`conversationTransition.ts`).
        const moved = conversationTransition(was, stepBefore, lifecycle, stepLabel());

        if (moved !== null) transition(moved.from, moved.to, at);

        // The turn decision the Design made in the pass, whether or not the pass wrote anything:
        // logged, never stored.
        const decision = result.report.decision;

        if (decision !== null) record("conversation.decision", at, decision);

        const failure = result.report.failure;

        if (failure !== null) degrade(failure.code, was, at);

        // A commit spoken over the agent in a Run that does not allow interruption, once,
        // from whichever pass filed it ignored.
        for (const ignored of speechIgnoredBy(before.stored.record, result.run.stored.record))
          record("run.participant_speech_ignored", at, ignored);
        const fact = result.recordChange?.fact;

        declaredBy(before);
        declaredBy(result.run);

        if (fact?.kind === "tool_call") {
          const call = execution.toolCall(fact.callId);
          const before = conversationPosition(was, stepBefore);
          record("runtime.tool_call_handled", at, {
            toolName: declaredTools.has(fact.name) ? fact.name : undeclaredTool,
            toolCallId: fact.callId,
            responseId: call?.responseId ?? null,
            argumentsBytes: call?.bytes ?? null,
            state: before,
            ...toolOutcome(fact.disposition, before, conversationPosition(lifecycle, stepLabel())),
          });
        }

        const conversation = conversationState(lifecycle, stepLabel());
        const key = conversation === null ? null : JSON.stringify(conversation);

        if (conversation !== null && key !== lastConversation) {
          lastConversation = key;
          publish("runtime.conversation_state", at, conversation);
        }

        if (was.phase === "starting" && lifecycle.phase === "live") {
          yield* startup({ stage: "liveAt", at: lifecycle.liveAt ?? at });
          yield* background.detach(readiness(at));
        }

        if (hasBegunEnding(lifecycle) && !endingPublished) {
          endingPublished = true;
          publish("runtime.ending", at, endingPayload(lifecycle, at, stopSource));
        }

        const frozen = result.run.stored.record;

        if (frozen.result === null && frozen !== before.stored.record && revisionChanged)
          yield* background.detach(deliverRevision(frozen, ledger.revision));
        const status = lifecycle.delivery?.status;

        if (status === "expired" && was.delivery?.status === "pending")
          record("runtime.publication_expired", at, {
            cutoffAt: (lifecycle.delivery?.frozenAt ?? at) + deliveryLimitMs,
            attemptCount: lifecycle.delivery?.attempts ?? 0,
            lastError: lastDeliveryError,
            source: "runtime_controller",
          });
        const result_ = frozen.result;

        if (result_ !== null && !completedPublished && start !== null) {
          completedPublished = true;
          // What waits is written first, so the summary counts it.
          diagnosticLog.write();
          record(
            "run.summary",
            at,
            summary.payload(
              store.saved(),
              alarm.requests(),
              diagnosticLog.tally(),
              execution.unclosedFragments(),
            ),
          );
          yield* execution.close;

          // The provider-led conversation assesses its closing only when the Run entered closing.
          if (lifecycle.finalOutput !== null)
            record("conversation.closing_assessment", at, {
              warnings: result_.warnings.filter(isClosingLimitation),
              finalizedAt: lifecycle.delivery?.frozenAt ?? at,
              endReason: result_.endReason,
            });
          diagnosticLog.flush();
          publish("session.closed", at, {});
          publish("runtime.controller_completed", at, {
            completion: completion(start.runId, result_),
          });
          finishStream();
        }
      });

    /**
     * A pass's write failed with `message`: the pass latches, its failure recorded as its class
     * alone (`writeFailureOf`), and the log told before the object resets, since nothing of this
     * life follows.
     */
    const latch = (message: string, at: number) =>
      Effect.gen(function* () {
        latched = true;
        record("run.write_failed", at, { message: writeFailureOf(message) });
        diagnosticLog.write();
        yield* execution.close;
        diagnosticLog.flush();
        // The next wake handles the Run from its last stored state, through the restart path.
        ctx.abort("run_write_failed");
      });

    // One pass, its write and its commands are never cut short: a driver's fiber that
    // delivered the event may be one a command of the pass interrupts, once the passes are done.
    const drain: Effect.Effect<void> = Effect.uninterruptible(
      Effect.gen(function* () {
        if (draining || latched || run === null) return;
        draining = true;
        yield* Effect.gen(function* () {
          for (;;) {
            const current: Run<Raw, Command> | null = run;

            if (current === null) return;
            const at = yield* now;
            let inbox = current.memory.inbox;
            const taken = pending.splice(0);
            summary.took(taken.length);

            for (const raw of taken) inbox = enqueue(inbox, { kind: "raw", raw });
            const ready: Run<Raw, Command> = { ...current, memory: { ...current.memory, inbox } };
            const result = runNextPass(ready, at);

            if (result === null) {
              run = ready;

              return;
            }

            summary.pass();

            /** Whether this pass ends the delivery of the Run's result, which settles the Run. */
            const settles =
              deliverySettled(result.run.stored.lifecycle) &&
              !deliverySettled(current.stored.lifecycle);
            let bytes = 0;

            if (result.write !== null) {
              const lifecycle = result.run.stored.lifecycle;

              // A pass that settles the delivery stores its marker in the same transaction as its
              // Lifecycle: both commit, or neither does and the pass latches, so that no life of
              // the object finds one without the other.
              const written = yield* Effect.exit(
                Effect.try({
                  try: () =>
                    store.writePass({
                      lifecycle: lifecycle === current.stored.lifecycle ? null : lifecycle,
                      recordChange: result.recordChange,
                      ...(settles ? { settledAt: at } : {}),
                    }),
                  catch: (cause) => new WriteFailed({ cause }),
                }),
              );

              if (Exit.isFailure(written)) {
                const failure = Cause.squash(written.cause);
                const cause = failure instanceof WriteFailed ? failure.cause : failure;
                yield* latch(cause instanceof Error ? cause.message : String(cause), at);

                return;
              }

              bytes = written.value;
            }

            run = result.run;
            const revisionBefore = ledger.revision;
            ledger = nextLedger(
              ledger,
              current.stored.record,
              result.run.stored.record,
              result.recordChange,
            );

            const handled =
              result.message === null ? null : execution.providerMessage(result.message);

            const acted =
              result.write !== null ||
              result.act.commands.length > 0 ||
              result.act.deliver !== null;

            // A pass that only took in a fragment of a provider message, and did nothing else,
            // leaves no record: the message that closes it carries its fragments.
            if (handled?.fragment !== true || acted)
              record("run.pass", at, {
                event: result.report.event,
                eventId: handled?.eventId ?? null,
                stages: [...result.report.stages],
                wrote: result.write !== null,
                bytes,
                commands: result.act.commands.map(execution.describe),
                filed: filedOf(result.recordChange),
                phase: result.run.stored.lifecycle.phase,
                phaseChanged: result.run.stored.lifecycle.phase !== current.stored.lifecycle.phase,
              });
            const acting: (() => void)[] = [];
            held = acting;
            yield* act(result.act).pipe(Effect.ensuring(Effect.sync(() => (held = null))));
            yield* passes(ready, result, at, ledger.revision !== revisionBefore);

            for (const publishHeld of acting) publishHeld();

            // The pass's records go out in the same synchronous step as its state write, so one
            // wait for durable storage covers both.
            if (settles) diagnosticLog.flush();
            else if (result.write !== null) diagnosticLog.write();
          }
        }).pipe(Effect.ensuring(Effect.sync(() => (draining = false))));

        if (latched || run === null) return;
        yield* reconcile(dueAt());
      }),
    );

    const send = (event: OutsideEvent) =>
      Effect.suspend(() => {
        if (run === null) return Effect.void;
        run = {
          ...run,
          memory: { ...run.memory, inbox: enqueue(run.memory.inbox, { kind: "event", event }) },
        };

        return drain;
      });

    // The readiness callback: an application whose own start failed stops the Run.
    const readiness = (liveAt: number) =>
      Effect.gen(function* () {
        const kept = start;

        // Only a Run with a delivery target gets the readiness callback (#1104).
        if (kept === null || kept.deliveryTarget === null) return;
        const target = targetOf(kept);
        const requested = yield* now;

        const disposition = yield* delivery
          .deliver(target, "reportReadiness", { runId: kept.runId, liveAt })
          .pipe(
            Effect.flatMap((answer) =>
              Effect.try(() => decodeApplicationStartupDisposition(answer)),
            ),
            untilDeadline(Math.min(kept.startupExpiresAt, requested + readinessBoundMs), () =>
              Effect.succeed(null),
            ),
            // A refusal, no answer, or an answer that breaks the disposition's contract decides
            // nothing.
            Effect.catch(() => Effect.succeed(null)),
          );

        // An application's failed start is answered as its required stop: `runtime_failed`.
        if (disposition?.runId === kept.runId && disposition.disposition === "failed") {
          stopSource = "application_startup_failed";
          yield* send({ source: "browser", kind: "stop", cause: "runtime_failed" });
        }
      });

    // Restart, and stored state that no longer decodes.

    /**
     * Stores that the Run's delivery settled where no pass's write does, which would latch: a marker
     * the storage refuses is logged, and left to a later life of the object, which sends a failed
     * Run's same result again while its time allows.
     */
    const keepSettled = (at: number) =>
      Effect.try({
        try: () => store.markSettled(at),
        catch: (cause) => new WriteFailed({ cause }),
      }).pipe(
        Effect.catchTag("WriteFailed", ({ cause }) =>
          Effect.logError("That the Run's delivery settled could not be stored", cause),
        ),
      );

    /**
     * What one attempt of a failed Run's result came to. A defect inside it, such as a retained
     * target that does not read, fails it for now, as an attempt that got no answer does, so that
     * the delivery is never left sending: it is due again at its retry until its cutoff, and then
     * settles, which leaves the object to its purge.
     */
    const failedAttempt = (
      kept: StoredEnvelope,
      failure: StoredFailure,
      maybeLive: boolean,
      deadlineAt: number,
    ) =>
      Effect.suspend(() =>
        deliverResult(
          delivery,
          {
            runId: kept.runId,
            target: targetOf(kept),
            snapshot: null,
            result: failedResult(kept, failure, maybeLive),
          },
          deadlineAt,
        ),
      ).pipe(
        Effect.catchDefect((defect) =>
          Effect.as(
            Effect.logError("A failed Run's delivery attempt failed with a defect", defect),
            { outcome: "temporary_failure", error: "delivery_defect" } satisfies AttemptOutcome,
          ),
        ),
      );

    /**
     * One attempt of a failed Run's result (`failedResult`), on the retry schedule without a
     * Lifecycle: bounded as the Run's attempts are, refused for good it is blocked, and failed for
     * now it is due again when the alarm wakes after the retry's wait, unless that is 30 s or more
     * after the failure (expired). Each outcome is recorded as the Run's deliveries' are.
     */
    const deliverFailed = (kept: StoredEnvelope, failure: StoredFailure, maybeLive: boolean) =>
      Effect.gen(function* () {
        const cutoffAt = failure.at + deliveryLimitMs;
        const at = yield* now;
        let retryAt: number | null = null;

        if (at < cutoffAt) {
          failedAttempts += 1;

          const outcome = yield* failedAttempt(
            kept,
            failure,
            maybeLive,
            Math.min(at + deliveryAttemptMs, cutoffAt),
          );

          lastDeliveryError = outcome.error;

          if (outcome.outcome === "permanent_refusal")
            record("runtime.publication_blocked", yield* now, {
              disposition: "blocked_nonretryable_callback",
              error: outcome.error,
              source: "runtime_controller",
            });

          if (outcome.outcome === "temporary_failure")
            retryAt = (yield* now) + retryWait(failedAttempts);
        } else retryAt = at;

        if (retryAt !== null && retryAt >= cutoffAt) {
          record("runtime.publication_expired", yield* now, {
            cutoffAt,
            attemptCount: failedAttempts,
            lastError: lastDeliveryError,
            source: "runtime_controller",
          });
          retryAt = null;
        }

        failedDelivery = retryAt === null ? "settled" : "due";
        failedDueAt = retryAt;

        if (retryAt === null) {
          yield* keepSettled(yield* now);
          diagnosticLog.flush();
        } else diagnosticLog.write();
        yield* reconcile(dueAt());
      });

    /** Sends a failed Run's result when an attempt is due; the alarm waits for it (`wake`). */
    const sendFailed = Effect.gen(function* () {
      const kept = named;
      const failure = failed;

      if (failedDelivery !== "due" || kept === null || failure === null) return;
      failedDelivery = "sending";
      failedDueAt = failure.at + deliveryLimitMs;
      yield* reconcile(dueAt());
      yield* background.awaited(deliverFailed(kept, failure, failedMaybeLive));
    });

    /**
     * Takes up a failed Run as storage holds it: what names it, whether it may have gone live, and
     * whether its result is due. None is when its delivery settled before, whether that result or
     * the Run's own went out then, nor when nothing says whom to send it to.
     */
    const foundFailed = (loaded: Extract<Loaded, { kind: "undecodable" | "failed" }>) => {
      start = loaded.start;
      named = namedBy(loaded);
      failedMaybeLive = loaded.callStored || !storesCalls;
      failedDelivery = named === null || loaded.settled ? "none" : "due";
    };

    const endUndecodable = (loaded: Extract<Loaded, { kind: "undecodable" }>) =>
      Effect.gen(function* () {
        const { undecodable, call: lateCall } = loaded;
        const at = yield* now;
        const failure: StoredFailure = { ...undecodable, at };
        store.keepFailure(failure);
        failed = failure;
        foundFailed(loaded);
        // A Run whose delivery settled before has nothing left to tell: its wake is no error.
        record("run.stored_state_undecodable", at, { ...undecodable, settled: loaded.settled });
        diagnosticLog.write();
        publish("runtime.ending", at, failedEndingPayload(at));

        if (named !== null)
          publish("runtime.controller_completed", at, {
            completion: failedCompletion(named.runId),
          });
        finishStream();

        // A Run whose delivery settled had ended, its call with it: nothing is hung up again.
        if (lateCall !== null && !loaded.settled)
          yield* execution.releaseLate(lateCall, named?.runId ?? null);
        yield* sendFailed;

        if (failedDelivery !== "none") return;
        // With nothing to deliver, the failed Run settled as it failed, and the alarm the Run left
        // set gives way to the object's purge.
        diagnosticLog.flush();
        yield* reconcile(dueAt());
      });

    const restore = (loaded: Exclude<Loaded, { kind: "empty" }>): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (loaded.kind) {
          case "failed":
            failed = loaded.failure;
            foundFailed(loaded);
            terminal = true;

            // A delivery cut short with the object's last life goes again while its time allows,
            // the same failure making the same result, and expires once it does not.
            return yield* sendFailed;
          case "undecodable":
            return yield* endUndecodable(loaded);
          case "run": {
            const handle = loaded.stored.lifecycle.executionHandle;
            const at = yield* now;
            const settled = deliverySettled(loaded.stored.lifecycle);

            // The marker of a delivery that settled, which the storage refused then.
            if (settled && !loaded.settled) yield* keepSettled(at);

            // The execution its Start runs on, which reads the settings its Start stored, before
            // anything else of the Run is taken up: settings that no longer decode end it as any
            // stored row that no longer decodes does (invariant 5), its call hung up and its result
            // told as its envelope names them.
            const performing = yield* Effect.result(
              Effect.try({
                try: () => execution.executionOf(loaded.start),
                catch: (cause) => new SettingsUndecodable({ reason: String(cause) }),
              }),
            );

            if (Result.isFailure(performing))
              return yield* endUndecodable({
                kind: "undecodable",
                undecodable: {
                  kind: "start",
                  version: String(defaultStoredCodecs.start.current.version),
                  reason: performing.failure.reason,
                },
                envelope: loaded.envelope,
                start: loaded.start,
                call: loaded.call,
                callStored: loaded.callStored,
                settled: loaded.settled || settled,
              });
            start = loaded.start;
            named = loaded.envelope;
            record("run.restarted", at, {
              phase: loaded.stored.lifecycle.phase,
              workerVersion: credentials.workerVersion,
            });
            yield* execution.restore(loaded.start, handle, loaded.call, loaded.stored.lifecycle);
            lastConversation = null;
            ledger = ledgerOf(loaded.changes);
            endingPublished = hasBegunEnding(loaded.stored.lifecycle);
            completedPublished = loaded.stored.record.result !== null;
            terminal = completedPublished;
            run = resumeAfterRestart(loaded.stored, performing.success);

            // A call created before the execution connected has no handle to be released by.
            const lateCall =
              handle === null && beforeEnded(loaded.stored.lifecycle.phase) ? loaded.call : null;

            yield* drain;

            if (lateCall !== null) yield* execution.releaseLate(lateCall, loaded.start.runId);

            // A wake of a Run that had settled records its restart after its last settlement: the
            // log is told again, since nothing follows it.
            if (idle()) diagnosticLog.flush();

            return;
          }
        }
      });

    /**
     * Whether this Run was accepted, as an application's acceptance query asks. With
     * no Run here, the answer is final: the fence is stored at once, in the same synchronous step,
     * so no later Start for this run id is accepted (`applicationStartup.ts`), and holds for the TTL
     * from now, whatever purge the object had scheduled before. A failed Run, even one that nothing
     * names any more, was accepted: its object stores no fence.
     */
    const resolveAcceptance = (runId: string) =>
      Effect.gen(function* () {
        if (named === null) {
          if (failed !== null) return "accepted" as const;
          const at = yield* now;
          store.keepFence({ runId }, purgeTtlMs === null ? null : at + purgeTtlMs);

          return "not_accepted" as const;
        }

        if (named.runId !== runId)
          return yield* new RequestConflict({ code: "runtime_controller_run_mismatch" });

        return "accepted" as const;
      });

    // Start.

    const refuse = (failure: RequestFailure) =>
      Effect.fail<StartFailure>({ failure, acceptance: "not_accepted" });

    /**
     * A failed Run whose Start no longer decodes takes no Start nor exchange: its run id was
     * accepted here, and its Run ended. Nothing is written over its failure.
     */
    const sealed = () =>
      Effect.fail<StartFailure>({ failure: runFailed(), acceptance: "accepted" });

    const replay = (
      kept: StoredStart,
      exchangeId: string,
    ): Effect.Effect<RuntimeConnectionResult, StartFailure> => {
      if (kept.exchangeId !== exchangeId)
        return Effect.fail({
          failure: new RequestConflict({ code: "connection_exchange_conflict" }),
          acceptance: "accepted",
        });
      const replayed = execution.replay(kept);

      if (replayed === null)
        return Effect.fail({
          failure: new RequestConflict({ code: "runtime_controller_start_in_progress" }),
          acceptance: "accepted",
        });

      return Effect.succeed({ runId: kept.runId, exchangeId, acceptance: "accepted", ...replayed });
    };

    const startRun = (
      request: HostedStartRequest,
    ): Effect.Effect<RuntimeConnectionResult, StartFailure> =>
      Effect.gen(function* () {
        if (start !== null) return yield* replay(start, request.connection.exchangeId);

        if (failed !== null) return yield* sealed();
        const prepared = yield* execution.prepare(request);
        const target = request.deliveryTarget ?? null;

        if (target !== null) {
          const authorized = yield* Effect.exit(
            delivery
              .authorize(target, request.runId, request.startupExpiresAt)
              .pipe(Effect.mapError((cause) => new AuthorizationFailed({ cause }))),
          );

          if (Exit.isFailure(authorized)) {
            const reason = authorized.cause.reasons.find(Cause.isFailReason);
            const error = reason?.error.cause;
            const refusal = error instanceof Error ? error.message : undefined;

            // An application that gave no answer, or refused for now, is unavailable, and its
            // record names why.
            if (refusal === "runtime_delivery_unavailable") {
              const why = error instanceof Error ? error.cause : undefined;

              // Why, in Runtime's codes alone: the platform's or the application's words may echo
              // anything, and the record never holds them.
              const failure = new DeliveryRefused({
                code: refusal,
                reason: unavailableReasonOf(why instanceof Error ? why.message : String(why)),
              });

              yield* Effect.logWarning(
                "The application was unavailable for the Start's authorization",
                failure.reason,
              );

              return yield* refuse(failure);
            }

            // The host refuses with a code its contract names; anything else is a defect, whose
            // cause is the authorization's own error, so its log and record name it.
            if (refusal !== undefined && isDeliveryRefusal(refusal))
              return yield* refuse(new DeliveryRefused({ code: refusal }));

            return yield* Effect.die(reason === undefined ? authorized.cause : error);
          }
        }

        const at = yield* now;
        const { conversation } = request.selection;
        const contract = inputContractOf(conversation);

        const started = catalog.start(
          prepared.execution,
          contract,
          request.execution.agentInput,
          request.silenceLimitMs ?? null,
          at,
        );

        if (started.kind === "refused")
          return yield* refuse(
            started.cause === "input"
              ? new RequestInvalid({ code: "invalid_conversation_input" })
              : new RequestConflict({ code: "conversation_selection_unavailable" }),
          );

        // A fingerprint of the opening instructions, for the Run's opening record.
        const instructions = started.run.memory.design?.view.instructions;
        const fingerprint = instructions === undefined ? null : yield* fingerprintOf(instructions);

        // Start already refused one only when the input or the pairing was refused, and another
        // Start may have been answered while the fingerprint was taken.
        if (start !== null) return yield* replay(start, request.connection.exchangeId);

        // A run id already answered "not accepted" is never created; checked in the same
        // synchronous step as the creation, so a fence and a Start cannot interleave.
        if (store.fenced())
          return yield* refuse(new RequestConflict({ code: "runtime_start_not_accepted" }));

        const kept: StoredStart = {
          runId: request.runId,
          exchangeId: request.connection.exchangeId,
          selection: request.selection,
          contract,
          input: request.execution.agentInput,
          settings: prepared.settings,
          interruption: prepared.execution.interruption,
          deliveryTarget: target,
          startupExpiresAt: request.startupExpiresAt,
          createdAt: at,
          reply: null,
          workerVersion: credentials.workerVersion,
          diagnosticsContext: diagnosticsContextOf(request),
        };

        const bytes = store.create(kept, started.write, started.recordChange);
        start = kept;
        named = envelopeOf(kept);
        run = started.run;
        record("run.started", at, {
          combination: {
            conversation: { id: conversation.id, version: conversation.version },
            execution: {
              id: request.selection.execution.id,
              version: request.selection.execution.version,
            },
          },
          contract,
          requested: {
            interruption: request.interruption ?? null,
            language: request.language,
            executionSettings: request.executionSettings,
          },
          limits: {
            timeLimitMs: started.run.stored.lifecycle.limits.timeLimitMs,
            closingAllowanceMs: started.run.stored.lifecycle.limits.closingAllowanceMs,
            silenceLimitMs: started.run.stored.lifecycle.limits.silenceLimitMs,
            startupExpiresAt: request.startupExpiresAt,
          },
          runtimeVersion: credentials.workerVersion,
          instructionsFingerprint: fingerprint,
          application: diagnosticsContextOf(request),
          bytes,
        });
        yield* startup({ stage: "runtimeAccepted", at });
        yield* startup({ stage: "modelPrepared", at });
        diagnosticLog.write();
        yield* act(started.act);
        yield* drain;
        const connected = yield* execution.connect(kept, request, started.act);
        start = connected.kept;

        return {
          runId: kept.runId,
          exchangeId: kept.exchangeId,
          acceptance: "accepted",
          reply: connected.reply,
          diagnostics: connected.diagnostics,
        } satisfies RuntimeConnectionResult;
      });

    return {
      started: () => start !== null,
      idle,
      dueAt,
      restore,
      start: startRun,
      exchange: (runId, exchangeId) =>
        Effect.gen(function* () {
          if (start === null && failed !== null) return yield* sealed();

          if (start === null || start.runId !== runId)
            return yield* Effect.fail<StartFailure>({
              failure: new RunNotStarted({ code: "runtime_controller_not_started" }),
              acceptance: "not_accepted",
            });

          return yield* replay(start, exchangeId);
        }),
      stop: (runId, endReason, source) =>
        Effect.gen(function* () {
          yield* requireRun(runId);
          const before = run?.stored.lifecycle.phase ?? null;

          // Before the Run is live, `/complete` changes nothing: the Run goes on to
          // start or fails at its starting bound.
          if (before === "starting")
            return {
              accepted: false,
              ending: false,
              idempotent: false,
              conflict: false,
              state: stateOf(runId),
            };
          // An outside request to end as the agent is ignored before the agent's side has
          // closed; once closing, the closing's own reason is kept whatever the Stop names.
          const ignored = endReason === "agent_requested_end" && before === "live";

          if (!ignored) {
            stopSource = source ?? "browser_request";
            yield* send({
              source: "browser",
              kind: "stop",
              cause: endReason === "agent_requested_end" ? "participant_stopped" : endReason,
            });
          }

          const lifecycle = run?.stored.lifecycle ?? null;
          const current = lifecycle?.end?.reason ?? (failed === null ? null : "runtime_failed");
          const accepted = !ignored && (before === "live" || before === "closing");
          const result = run?.stored.record.result ?? null;

          const answer: StopAnswer = {
            accepted,
            ending: lifecycle?.phase === "ending",
            idempotent: !accepted && current === endReason,
            conflict: current !== null && current !== endReason,
            state: stateOf(runId),
          };

          return result === null || start === null
            ? answer
            : { ...answer, completion: completion(start.runId, result) };
        }),
      presence: (runId, mediaPresent) =>
        Effect.gen(function* () {
          yield* requireRun(runId);
          const phase = run?.stored.lifecycle.phase;

          if (phase !== "live" && phase !== "closing")
            return { accepted: false, state: stateOf(runId) };
          yield* send({ source: "browser", kind: "browser_presence_report", mediaPresent });

          if (!presenceSeen) {
            presenceSeen = true;
            yield* startup({ stage: "firstPresence", at: yield* now });
          }

          return { accepted: true, state: stateOf(runId) };
        }),
      mediaReady: (runId) =>
        Effect.gen(function* () {
          yield* requireRun(runId);

          if (run?.stored.lifecycle.phase === "starting")
            yield* send({ source: "browser", kind: "browser_audio_ready" });
        }),
      attach: (runId, request) =>
        Effect.gen(function* () {
          yield* requireRun(runId);

          return yield* execution.attach(request);
        }),
      requiredStop: (runId) =>
        Effect.gen(function* () {
          const acceptance = yield* resolveAcceptance(runId);

          // An application's required stop ends an accepted Run as `runtime_failed`.
          if (acceptance === "accepted") {
            stopSource = "application_startup_failed";
            yield* send({ source: "browser", kind: "stop", cause: "runtime_failed" });
          }

          return { acceptance };
        }),
      acceptance: resolveAcceptance,
      // The alarm then waits for the attempts in flight (`alarm.ts`): each failure is caught
      // and answered. A failed Run has no pass to set the alarm again: it is set here, and each
      // attempt then sets it for its own retry.
      wake: Effect.gen(function* () {
        yield* drain;
        yield* sendFailed;

        if (run === null) yield* reconcile(dueAt());
      }),
      state: (runId) =>
        Effect.gen(function* () {
          if (named === null) {
            if (failed === null) return null;

            // A failed Run that nothing names any more is named only by the run id asked for.
            if (runId === null) return yield* runFailed();

            return stateOf(runId);
          }

          if (runId !== null && named.runId !== runId)
            return yield* new RequestConflict({ code: "runtime_controller_run_mismatch" });

          return stateOf(runId);
        }),
      events: (runId, sessionId, durationMs) =>
        Effect.gen(function* () {
          yield* requireRun(runId);
          const current = execution.sessionId();

          if (sessionId !== null && current !== null && sessionId !== current)
            return yield* new RequestConflict({ code: "session_mismatch" });
          const encoder = new TextEncoder();
          let close: () => void = () => undefined;
          // The stream's bound, released when the stream closes first.
          let release: () => void = () => undefined;

          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const write = (event: BrowserEvent) => {
                controller.enqueue(encoder.encode(`event: ${event.name}\n`));
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event.payload)}\n\n`));
              };

              const listener = { write, end: () => close() };
              close = () => {
                release();
                listeners.delete(listener);

                try {
                  controller.close();
                } catch {
                  // Already closed by its reader.
                }
              };

              for (const event of events) write(event);

              if (terminal) {
                close();

                return;
              }

              listeners.add(listener);
            },
            cancel() {
              close();
            },
          });

          // The stream is served from memory and bounded by its requested duration.
          const bound = yield* Effect.forkDetach(
            Effect.andThen(
              Effect.sleep(durationMs),
              Effect.sync(() => close()),
            ),
          );

          release = () => {
            Effect.runForkWith(runtime)(Fiber.interrupt(bound));
          };

          if (terminal) release();

          return body;
        }),
      connectionFailed: (answered) =>
        Effect.gen(function* () {
          const at = yield* now;

          // A failure before any Run is recorded under the Start that failed; with neither, as for
          // a repeated exchange, there is nothing to record it under. A failed Run that nothing
          // names any more keeps its records its own: a Start it refused never takes them over.
          if (named === null) {
            if (answered.start === null) return;
            const { execution, conversation } = answered.start.selection;

            if (failed === null)
              refused = {
                runId: answered.runId,
                executionId: execution.id,
                conversationId: conversation.id,
              };
          }

          record(
            "runtime.start_failed",
            at,
            startFailedPayload(
              answered,
              named === null ? "not_accepted" : "accepted",
              unreachedStage(),
            ),
          );

          // A refused Start's record is its last, and so is one that follows the last settlement of
          // a Run, such as a connection that failed once its Run had ended: nothing follows to tell
          // the log.
          if (named === null || idle()) diagnosticLog.flush();
        }),
    };
  });
}
