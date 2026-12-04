/**
 * The Lifecycle (S3): the Run's phases, Stop, failures, hard deadlines, the end reason, the
 * warnings, the directives of closing and Ending, and attempt records. It applies proposals and
 * never refuses one; only it changes the phase (D2, R4). It never runs design code and has no
 * notion of steps (R8). Moves are a type parameter: it passes them through and cannot look
 * inside them.
 *
 * - Starting: the execution must connect within package 7's start budget, then browser audio
 *   must be ready within package 7's media deadline, or the Run fails (D20). Both in, the Run
 *   goes live and the Design's opening moves are released (D4); the time limit and the presence
 *   deadline start then.
 * - Live: `close` enters closing: input closes, the cutoff comes from the declared allowance, the
 *   final output is noted, and the reason comes from the cause (D5, D12). The output in flight
 *   always finishes: the farewell's output is the final one, or with no farewell the output in
 *   flight is, and with neither there is nothing to hear and the margin starts at once. `fail`
 *   enters Ending.
 * - The time limit is heard by the Design first: `close` in that pass closes with
 *   `timebox_reached`, a `fail` in that pass fails the Run, otherwise the Run ends with it and
 *   the pass's moves are dropped (D6, D2).
 * - Closing ends at the final output played plus the margin (D18) or at the cutoff, whichever
 *   comes first; `closing_cutoff_exhausted` is added only when the final output had not played,
 *   and the reason is kept (R8). A provider failure that ends the closing keeps the reason and
 *   interrupts the interview, as package 7's (D12, #1154).
 * - Ending has its own cutoff: what is still outstanding then fails with package 7's timeout
 *   warnings and the Run ends (D19). Every warning is package 7's (D22).
 * - A restart ends the Run (D14) and is handled before any deadline that fell due while the
 *   Runtime was down (D21); Ending's directives then go to a fresh Performer. One while live
 *   warns that the final input may be incomplete once Ending's settlement of the last answer has
 *   an outcome, as package 7's does when it gives that final input up.
 * - Every deadline is one of the Lifecycle's typed timers, stored here through its codec; it
 *   reaches the Run only as a timer fired on the one clock, and only the Lifecycle interprets it
 *   (R11, D26).
 * - Presence, as package 7's (D20): the presence deadline is set 15 s after the Run goes live,
 *   and each browser presence report, live or closing, moves it to 15 s after that report,
 *   unless the report says the participant's media is absent and the previous report already
 *   did. Running out ends a live Run with `participant_disconnected`, and ends a closing like
 *   Stop, with the reason kept (R8). When it falls due at exactly the time limit, the time limit
 *   is handled first, as package 7 gives it the tie: the time limit is armed before the
 *   presence deadline, and each renewal stores the presence deadline after it.
 * - The execution handle is the Run's own execution's, kept as the execution reports it until
 *   the Run ends (R12).
 * - Delivery: the frozen result is delivered once the Run has ended. Each attempt is recorded
 *   before it goes out, with a `DeliveryRetry` timer set for when the next attempt would be due
 *   had this one failed at its 4 s bound, so an attempt lost with the Runtime is sent again on
 *   D27's schedule and never counted twice. A temporary failure moves that timer to 2 s after the
 *   attempt, doubling up to 8 s, as package 7's bounded publication retries; retries stop 30 s
 *   after the result froze (expired), and a permanent refusal stops them at once (blocked). An
 *   outcome answers only the attempt it names. Each attempt's own bound is the delivery driver's
 *   (R11). The status is stored with the Run (D27).
 * - The times the result reports: when the Run went live and when it began to end, kept as they
 *   happen (D12).
 *
 * Piece: lifecycle
 * Implements: S3, R4, R8, R11, R12, D2, D4, D5, D6, D12, D14, D18, D19, D20, D21, D22, D26, D27, E0, E2, E3, E6
 * Plan: ../../../docs/plans/runtime-target-design.md#rules
 */
import {
  applicationStartupBudgetMs,
  resultDeliveryGraceMs,
  runtimeFinalizationAllowanceMs,
} from "../../shared/contracts/interviewLifecyclePolicy.ts";
import {
  chooseEndingOperations,
  cutoffWarning,
  directiveFor,
  directiveIdOf,
  failureWarning,
  lateRelease,
  outcomeWarnings,
  uncertainWarning,
  type AttemptRecord,
  type Connection,
  type Directive,
  type Farewell,
  type LifecyclePlayback,
  type OperationOutcome,
} from "./directives.ts";
import {
  closingWarningFor,
  describeCause,
  endReasonFor,
  interruptsClosing,
  isCompletingReason,
  outcomeFor,
  type RuntimeEndReason,
  type ClosingEndCause,
  type EndCause,
  type StopCause,
  type RuntimeTerminalOutcome,
  type RuntimeWarning,
} from "./endReasons.ts";
import { beforeEnded, type Phase } from "./phases.ts";
import {
  LifecycleTimer,
  storedTimer,
  timerBody,
  type LifecycleTimerTag,
  type StoredTimer,
  type StoredTimerBody,
} from "./timers.ts";

/** The margin after the final output has played before the closing ends (D18, #1018). */
export const marginMs = 2_000;

/** Ending's cutoff: package 7's finalization window (D19). */
export const endingCutoffMs = runtimeFinalizationAllowanceMs;

/** The execution connects within package 7's start budget, counted from the Run's creation. */
export const startingBudgetMs = applicationStartupBudgetMs;

/**
 * Browser audio is ready within package 7's media deadline, counted from the execution's
 * connection (`liveEvidenceAt + 15_000` in `worker/runtime/interviewFinalizationRepository.ts`).
 */
export const browserAudioDeadlineMs = 15_000;

/** Package 7's `browserPresenceGraceMs` (`worker/runtime/interviewStartupCoordinator.ts`). */
export const presenceGraceMs = 15_000;

/**
 * Package 7's bounded publication retries (`worker/runtime/runtimePublicationOutbox.ts`): the
 * first retry waits 2 s, each next one twice as long, at most 8 s.
 */
export const deliveryRetryFirstMs = 2_000;
export const deliveryRetryMaxMs = 8_000;

/** Retries stop this long after the result froze: package 7's result delivery grace. */
export const deliveryLimitMs = resultDeliveryGraceMs;

/** One delivery attempt's bound: package 7's callback attempt timeout (`callbackAttemptTimeoutMs`). */
export const deliveryAttemptMs = 4_000;

/** The identity the Lifecycle gives the closing's output, so it can recognize its playback. */
export const closingOutputId = "run:closing";

export type LifecycleLimits = Readonly<{ timeLimitMs: number; closingAllowanceMs: number }>;

/** How delivering the frozen result stands: still trying, or how it stopped (D27). */
export type Delivery = Readonly<{
  status: "pending" | "delivered" | "blocked" | "expired";
  attempts: number;
  frozenAt: number;
}>;

/** What the delivery driver says of one attempt (D27). */
export type DeliveryOutcome = "delivered" | "temporary_failure" | "permanent_refusal";

/** The delivery driver's answer for one attempt, which it names by its number (D27). */
export type DeliveryAnswer = Readonly<{ attempt: number; outcome: DeliveryOutcome }>;

export type End = Readonly<{
  reason: RuntimeEndReason;
  outcome: RuntimeTerminalOutcome;
  cause: string;
  /**
   * Whether Product receives the interview as interrupted rather than completed (D12): the end
   * reason is not one of completion, or a provider failure ended the closing (#1154).
   */
  interrupted: boolean;
}>;

/**
 * The output whose playback ends the closing; none when there is nothing left to hear.
 * `retainedReply` marks a reply left to finish rather than a farewell.
 */
export type FinalOutput = Readonly<{
  outputId: string | null;
  played: boolean;
  retainedReply: boolean;
}>;

export type LifecycleState = Readonly<{
  phase: Phase;
  readiness: Readonly<{ browserAudio: boolean; execution: boolean }>;
  /** Whether the execution was asked to connect; a Run whose Design faulted at creation never was. */
  executionRequested: boolean;
  limits: LifecycleLimits;
  /** The Lifecycle's armed timers, stored through their codec (D26). */
  timers: readonly StoredTimer[];
  inputClosed: boolean;
  finalOutput: FinalOutput | null;
  end: End | null;
  attempts: readonly AttemptRecord[];
  /** Opaque: what a fresh Performer needs to carry out Ending after a restart (R12). */
  executionHandle: string | null;
  /** Whether the last browser presence report said the participant's media is present (D20). */
  mediaPresent: boolean | null;
  delivery: Delivery | null;
  /** When the Run went live, or null while it never did. */
  liveAt: number | null;
  /** When the Run began to end: it entered Ending (package 7's `endingStartedAt`). */
  endingAt: number | null;
}>;

export type LifecycleRequest =
  | Readonly<{ kind: "close"; farewell: Farewell }>
  | Readonly<{ kind: "fail"; cause: string }>;

export type LifecycleProposal<M> =
  | Readonly<{ kind: "moves"; moves: readonly M[] }>
  | Readonly<{ kind: "request"; request: LifecycleRequest }>;

export type LifecycleEvent =
  | Readonly<{ kind: "browser_audio_ready" }>
  | Readonly<{ kind: "execution_connected"; handle: string }>
  | Readonly<{ kind: "stop"; cause: StopCause }>
  | Readonly<{ kind: "browser_presence_report"; mediaPresent: boolean }>
  | Readonly<{ kind: "timer_fired"; timer: FiredLifecycleTimer }>
  | Readonly<{ kind: "output_played"; outputId: string }>
  | Readonly<{ kind: "provider_failure"; code: string }>
  | Readonly<{ kind: "connection_lost" }>
  | (Readonly<{ kind: "ending_operation_outcome"; directiveId: string }> & OperationOutcome)
  | (Readonly<{ kind: "delivery_outcome" }> & DeliveryAnswer)
  | Readonly<{ kind: "restart" }>;

/** One of the Lifecycle's timers, as the clock delivers it: unchanged since it was stored. */
export type FiredLifecycleTimer = Readonly<{
  id: string;
  owner: "lifecycle";
  body: StoredTimerBody;
}>;

/**
 * One pass's input: a proposal to apply, or a lifecycle event with the proposal that goes with
 * it (the Design's answer to the time limit, or the held opening moves on readiness).
 */
export type LifecycleInput<M> =
  | Readonly<{ kind: "proposal"; proposal: LifecycleProposal<M> }>
  | Readonly<{ kind: "event"; event: LifecycleEvent; proposal: LifecycleProposal<M> | null }>;

export type LifecycleContext = Readonly<{ now: number; playback: LifecyclePlayback }>;

export type LifecycleOutput<M> = Readonly<{
  state: LifecycleState;
  /** Applied moves: the proposal's own, unchanged. */
  moves: readonly M[];
  directives: readonly Directive[];
  warnings: readonly RuntimeWarning[];
  /** True when the frozen result must be delivered after this pass's write. */
  deliver: boolean;
}>;

/** A Run just created: its execution was asked to connect, within the start budget (D20). */
export function createLifecycle(limits: LifecycleLimits, now: number): LifecycleState {
  return {
    phase: "starting",
    readiness: { browserAudio: false, execution: false },
    executionRequested: true,
    limits,
    timers: [storedTimer(LifecycleTimer.cases.Starting.make({}), now + startingBudgetMs)],
    inputClosed: false,
    finalOutput: null,
    end: null,
    attempts: [],
    executionHandle: null,
    mediaPresent: null,
    delivery: null,
    liveAt: null,
    endingAt: null,
  };
}

/**
 * A Run whose Design faulted while it was being created fails before it starts (X10). No
 * execution was asked to connect, so Ending has nothing to do and the Run ends at once. The
 * declared limits are kept when the declarations themselves did not fault.
 */
export function failAtStart<M>(
  detail: string,
  limits: LifecycleLimits | null,
  now: number,
): LifecycleOutput<M> {
  const created: LifecycleState = {
    ...createLifecycle(limits ?? { timeLimitMs: 0, closingAllowanceMs: 0 }, now),
    executionRequested: false,
  };

  return enterEnding(created, { kind: "design_fail", detail }, { now, playback: silent });
}

const silent: LifecyclePlayback = { outputs: [], audioPlaying: false };

export function lifecycleStep<M>(
  state: LifecycleState,
  input: LifecycleInput<M>,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (input.kind === "proposal") return applyProposal(state, input.proposal, context);
  const { event, proposal } = input;

  switch (event.kind) {
    case "browser_audio_ready":
      return becomeReady(state, { ...state.readiness, browserAudio: true }, proposal, context);
    case "execution_connected":
      return connected(state, event.handle, proposal, context);
    case "stop":
      return stopped(state, event.cause, context);
    case "browser_presence_report":
      return presenceReported(state, event.mediaPresent, context);
    case "timer_fired":
      return timerFired(state, event.timer, proposal, context);
    case "output_played":
      return finalOutputPlayed(state, event.outputId, context);
    case "provider_failure":
      return executionFailed(state, `provider_failure: ${event.code}`, context);
    case "connection_lost":
      return connectionLost(state, context);
    case "ending_operation_outcome":
      return operationSettled(state, event.directiveId, event, context);
    case "delivery_outcome":
      return deliveryOutcome(state, event, context);
    case "restart":
      return restarted(state, context);
  }
}

/**
 * One of the Lifecycle's timers fell due (D26). A timer no longer armed is stale and changes
 * nothing; an armed one is disarmed, decoded through its codec and matched by its type.
 */
function timerFired<M>(
  state: LifecycleState,
  fired: FiredLifecycleTimer,
  proposal: LifecycleProposal<M> | null,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (!state.timers.some((timer) => timer.id === fired.id)) return unchanged(state);
  const due = withoutTimer(state, fired.id);

  return LifecycleTimer.match(timerBody(fired), {
    Starting: () =>
      due.phase === "starting"
        ? enterEnding<M>(due, { kind: "starting_deadline" }, context)
        : unchanged<M>(due),
    PresenceGrace: () =>
      endFromAnyPhase<M>(due, { kind: "presence_grace" }, { kind: "presence_grace" }, context),
    TimeLimit: () => timeLimitReached(due, proposal, context),
    ClosingCutoff: () => endClosing<M>(due, { kind: "closing_cutoff" }, context),
    MarginEnd: () => endClosing<M>(due, { kind: "margin_end" }, context),
    EndingCutoff: () => endingCutoff<M>(due, context),
    DeliveryRetry: (retry) => attemptDelivery<M>(due, retry.attempt, context),
  });
}

function unchanged<M>(state: LifecycleState): LifecycleOutput<M> {
  return { state, moves: [], directives: [], warnings: [], deliver: false };
}

/** The pass runs the Design only while live (R5), so a proposal always meets a live Run. */
function applyProposal<M>(
  state: LifecycleState,
  proposal: LifecycleProposal<M>,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (proposal.kind === "moves") return { ...unchanged<M>(state), moves: proposal.moves };

  return applyRequest(state, proposal.request, { kind: "close" }, context);
}

function applyRequest<M>(
  state: LifecycleState,
  request: LifecycleRequest,
  closeCause: Extract<EndCause, { kind: "close" | "time_limit" }>,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (request.kind === "fail")
    return enterEnding(state, { kind: "design_fail", detail: request.cause }, context);

  return enterClosing(state, request, closeCause, context);
}

function becomeReady<M>(
  state: LifecycleState,
  readiness: LifecycleState["readiness"],
  opening: LifecycleProposal<M> | null,
  context: LifecycleContext,
): LifecycleOutput<M> {
  // A readiness already reported changes nothing, so the pass sees the state unchanged (D13).
  const ready: LifecycleState =
    readiness.browserAudio === state.readiness.browserAudio &&
    readiness.execution === state.readiness.execution
      ? state
      : { ...state, readiness };

  if (state.phase !== "starting") return unchanged(ready);

  if (!readiness.browserAudio || !readiness.execution) {
    // Connected, waiting for browser audio: package 7's media deadline replaces the budget.
    if (readiness.execution && !state.readiness.execution)
      return unchanged(
        withTimer(
          ready,
          LifecycleTimer.cases.Starting.make({}),
          context.now + browserAudioDeadlineMs,
        ),
      );

    return unchanged(ready);
  }

  // The time limit first: a presence deadline due at the same time comes after it (D20).
  const live: LifecycleState = withTimer(
    withTimer(
      { ...withoutTimer(ready, "Starting"), phase: "live", liveAt: context.now },
      LifecycleTimer.cases.TimeLimit.make({}),
      context.now + state.limits.timeLimitMs,
    ),
    LifecycleTimer.cases.PresenceGrace.make({}),
    context.now + presenceGraceMs,
  );

  return { ...unchanged<M>(live), moves: opening?.kind === "moves" ? opening.moves : [] };
}

/**
 * The execution connected. While starting, its handle is stored and the Run may go live. An
 * execution that connects after the Run began ending is never stored as the Run's: while
 * ending, the release Ending already holds for it releases it; after the end, a release goes out
 * on its own, since the frozen result can no longer change.
 */
function connected<M>(
  state: LifecycleState,
  handle: string,
  opening: LifecycleProposal<M> | null,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.phase === "starting")
    return becomeReady(
      { ...state, executionHandle: handle },
      { ...state.readiness, execution: true },
      opening,
      context,
    );

  if ((state.phase === "ended" || state.phase === "delivered") && !state.readiness.execution)
    return { ...unchanged<M>(state), directives: [lateRelease] };

  return unchanged(state);
}

/**
 * A browser presence report, live or closing (D20): the presence deadline moves to 15 s after it,
 * unless the media is absent and the previous report already said so, which keeps the deadline
 * the first absence set (`#recordPresence` in `worker/runtime/interviewRuntimeController.ts`).
 */
function presenceReported<M>(
  state: LifecycleState,
  mediaPresent: boolean,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.phase !== "live" && state.phase !== "closing") return unchanged(state);
  const reported: LifecycleState = { ...state, mediaPresent };
  const stillAbsent = !mediaPresent && state.mediaPresent === false;

  if (stillAbsent && isArmed(state, "PresenceGrace")) return unchanged(state);

  return unchanged(
    withTimer(reported, LifecycleTimer.cases.PresenceGrace.make({}), context.now + presenceGraceMs),
  );
}

function timeLimitReached<M>(
  state: LifecycleState,
  proposal: LifecycleProposal<M> | null,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.phase !== "live") return unchanged(state);

  if (proposal?.kind === "request")
    return applyRequest(state, proposal.request, { kind: "time_limit" }, context);

  // The Lifecycle's own event takes the Run out of live: this pass's moves are dropped (D2).
  return enterEnding(state, { kind: "time_limit" }, context);
}

function enterClosing<M>(
  state: LifecycleState,
  request: Extract<LifecycleRequest, { kind: "close" }>,
  cause: Extract<EndCause, { kind: "close" | "time_limit" }>,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const reason = endReasonFor(cause);

  // The output in flight always finishes (D5): with no farewell it is the closing's last output.
  const retained =
    request.farewell.kind === "none" ? (unplayedOutput(context.playback)?.outputId ?? null) : null;

  const finalOutputId = request.farewell.kind === "sentence" ? closingOutputId : retained;
  const nothingToHear = finalOutputId === null;

  const closing: LifecycleState = {
    ...state,
    phase: "closing",
    inputClosed: true,
    end: endOf(reason, cause),
    finalOutput: {
      outputId: finalOutputId,
      played: nothingToHear,
      retainedReply: retained !== null,
    },
    // The time limit is over; the presence deadline keeps running (D20).
    timers: state.timers.filter((timer) => timer.id === "PresenceGrace"),
  };

  const cutoff = withTimer(
    closing,
    LifecycleTimer.cases.ClosingCutoff.make({}),
    context.now + state.limits.closingAllowanceMs,
  );

  const timed = nothingToHear
    ? withTimer(cutoff, LifecycleTimer.cases.MarginEnd.make({}), context.now + marginMs)
    : cutoff;

  return {
    ...unchanged<M>(timed),
    directives: [
      {
        kind: "close_input",
        farewell: request.farewell,
        closingOutputId: request.farewell.kind === "sentence" ? closingOutputId : null,
      },
    ],
  };
}

function finalOutputPlayed<M>(
  state: LifecycleState,
  outputId: string,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const final = state.finalOutput;

  if (state.phase !== "closing" || final === null || final.played || final.outputId !== outputId)
    return unchanged(state);

  return unchanged(
    withTimer(
      { ...state, finalOutput: { ...final, played: true } },
      LifecycleTimer.cases.MarginEnd.make({}),
      context.now + marginMs,
    ),
  );
}

/**
 * A Stop, carrying the end reason package 7 gives the request that asked for it (D12): from
 * starting or live that reason ends the Run; a closing keeps its own and ends early (R8). A Stop
 * because the application's own start failed (`runtime_failed`) during Ending notes that the
 * Runtime failed while finalizing, as package 7 does, unless the Run was already failing.
 */
function stopped<M>(
  state: LifecycleState,
  cause: StopCause,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.phase === "ending" && cause === "runtime_failed" && state.end?.reason !== cause)
    return { ...unchanged<M>(state), warnings: ["runtime_failed_during_finalization"] };

  return endFromAnyPhase(state, { kind: "stop", cause }, { kind: "stop" }, context);
}

function endFromAnyPhase<M>(
  state: LifecycleState,
  cause: EndCause,
  closingCause: ClosingEndCause,
  context: LifecycleContext,
): LifecycleOutput<M> {
  switch (state.phase) {
    case "starting":
    case "live":
      return enterEnding(state, cause, context);
    case "closing":
      return endClosing(state, closingCause, context);
    case "delivered":
    case "ended":
    case "ending":
      return unchanged(state);
  }
}

/**
 * A provider failure. In Ending the execution can no longer answer: what it was asked to do is
 * settled as failed, and the Run, which was ending for another reason, notes that the Runtime
 * failed while finalizing.
 */
function executionFailed<M>(
  state: LifecycleState,
  detail: string,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.phase === "ending") {
    const duringFinalization: readonly RuntimeWarning[] =
      state.end?.reason === "runtime_failed" ? [] : ["runtime_failed_during_finalization"];

    return settleOutstanding(state, failureWarning, duringFinalization, context);
  }

  return endFromAnyPhase(state, { kind: "failure", detail }, { kind: "failure", detail }, context);
}

/**
 * The provider closed the session. In Ending that settles what a closed session contains (no
 * reply, output or input continues; the session needs no release), but a last answer still
 * outstanding is lost with it.
 */
function connectionLost<M>(state: LifecycleState, context: LifecycleContext): LifecycleOutput<M> {
  if (state.phase !== "ending")
    return endFromAnyPhase(
      state,
      { kind: "failure", detail: "connection_lost" },
      { kind: "failure", detail: "connection_lost" },
      context,
    );

  const attempts = state.attempts.map((attempt): AttemptRecord =>
    attempt.status !== "sent"
      ? attempt
      : { ...attempt, status: attempt.operation === "settle_last_answer" ? "failed" : "done" },
  );

  const lost: readonly RuntimeWarning[] = state.attempts.some(
    (attempt) => attempt.status === "sent" && attempt.operation === "settle_last_answer",
  )
    ? ["final_input_may_be_incomplete", "session_closed_with_pending_input"]
    : [];

  return afterSettling(
    { ...state, attempts },
    [...lostWithRestart(state, attempts), ...lost],
    context,
  );
}

function endClosing<M>(
  state: LifecycleState,
  cause: ClosingEndCause,
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.phase !== "closing" || state.end === null) return unchanged(state);
  const final = state.finalOutput;

  const warning =
    final === null || final.played ? null : closingWarningFor(cause, final.retainedReply);

  const end = interruptsClosing(cause) ? { ...state.end, interrupted: true } : state.end;

  return enterEndingWith(
    state,
    end,
    warning === null ? [] : [warning],
    connectionFor(state, cause.kind === "restart"),
    context,
  );
}

function enterEnding<M>(
  state: LifecycleState,
  cause: EndCause,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const reason = endReasonFor(cause);
  const end = endOf(reason, cause);

  return enterEndingWith(state, end, [], connectionFor(state, cause.kind === "restart"), context);
}

function endOf(reason: RuntimeEndReason, cause: EndCause): End {
  return {
    reason,
    outcome: outcomeFor(reason),
    cause: describeCause(cause),
    interrupted: !isCompletingReason(reason),
  };
}

/** The cause a Run that restarted while starting or live keeps (D14). */
const restartCause = describeCause({ kind: "restart" });

/**
 * A restart while live lost the session that held the last answer before Ending could settle it:
 * once Ending's settlement of the last answer has an outcome, whatever the fresh execution could
 * still tell, the final input may be incomplete, as package 7's drain gives up a final input whose
 * settlement no session carried (`settleFinalInputAtDrain` in
 * `worker/runtime/conversationObserve.ts`). The warning arises with that outcome, as package 7's
 * arises when it gives the final input up: after a release whose start reports what the side
 * connection may have missed, and before the release's answer (D22). A restart while closing
 * comes after the closing settled the last answer, and its own warning says what is uncertain.
 */
function lostWithRestart(
  before: LifecycleState,
  attempts: readonly AttemptRecord[],
): readonly RuntimeWarning[] {
  const settling = (records: readonly AttemptRecord[]) =>
    records.some(
      (attempt) => attempt.operation === "settle_last_answer" && attempt.status === "sent",
    );

  return before.end?.cause === restartCause &&
    before.liveAt !== null &&
    settling(before.attempts) &&
    !settling(attempts)
    ? ["final_input_may_be_incomplete"]
    : [];
}

/** A connection still being made dies with a restart; a connected one is released by handle. */
function connectionFor(state: LifecycleState, restart: boolean): Connection {
  if (state.readiness.execution) return "connected";

  return state.executionRequested && !restart ? "requested" : "none";
}

function enterEndingWith<M>(
  state: LifecycleState,
  end: End,
  warnings: readonly RuntimeWarning[],
  connection: Connection,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const attempts = chooseEndingOperations(connection, context.playback);

  const ending: LifecycleState = {
    ...state,
    phase: "ending",
    endingAt: context.now,
    end,
    inputClosed: true,
    timers: [storedTimer(LifecycleTimer.cases.EndingCutoff.make({}), context.now + endingCutoffMs)],
    attempts,
  };

  if (attempts.length === 0) return finalize(ending, warnings, context);

  return { ...unchanged<M>(ending), directives: attempts.map(directiveFor), warnings };
}

function operationSettled<M>(
  state: LifecycleState,
  directiveId: string,
  reported: OperationOutcome,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const attempt = state.attempts.find(
    (candidate) => candidate.status === "sent" && directiveIdOf(candidate) === directiveId,
  );

  if (state.phase !== "ending" || attempt === undefined) return unchanged(state);
  const status: AttemptRecord["status"] = reported.outcome === "done" ? "done" : "failed";

  const attempts = state.attempts.map((candidate) =>
    candidate === attempt ? { ...candidate, status } : candidate,
  );

  return afterSettling(
    { ...state, attempts },
    [...lostWithRestart(state, attempts), ...outcomeWarnings(attempt.operation, reported)],
    context,
  );
}

/** Ending's cutoff (D19): what is still outstanding fails with package 7's timeout warnings. */
function endingCutoff<M>(state: LifecycleState, context: LifecycleContext): LifecycleOutput<M> {
  if (state.phase !== "ending") return unchanged(state);
  const outstanding = state.attempts.filter((attempt) => attempt.status === "sent");

  const attempts = state.attempts.map((attempt) =>
    attempt.status === "sent" ? { ...attempt, status: "failed" as const } : attempt,
  );

  return finalize(
    { ...state, attempts },
    [...lostWithRestart(state, attempts), ...cutoffWarning(outstanding)],
    context,
  );
}

function settleOutstanding<M>(
  state: LifecycleState,
  warningOf: (operation: AttemptRecord["operation"]) => readonly RuntimeWarning[],
  extra: readonly RuntimeWarning[],
  context: LifecycleContext,
): LifecycleOutput<M> {
  const outstanding = state.attempts.filter((attempt) => attempt.status === "sent");

  const attempts = state.attempts.map((attempt) =>
    attempt.status === "sent" ? { ...attempt, status: "failed" as const } : attempt,
  );

  return afterSettling(
    { ...state, attempts },
    [
      ...extra,
      ...lostWithRestart(state, attempts),
      ...outstanding.flatMap((attempt) => warningOf(attempt.operation)),
    ],
    context,
  );
}

function afterSettling<M>(
  state: LifecycleState,
  warnings: readonly RuntimeWarning[],
  context: LifecycleContext,
): LifecycleOutput<M> {
  if (state.attempts.some((attempt) => attempt.status === "sent"))
    return { ...unchanged<M>(state), warnings };

  return finalize(state, warnings, context);
}

/**
 * Ending's operations have all settled, or its cutoff passed: the Run has ended (D23). The
 * result freezes now and its first delivery goes out after this pass's write (D27).
 */
function finalize<M>(
  state: LifecycleState,
  warnings: readonly RuntimeWarning[],
  context: LifecycleContext,
): LifecycleOutput<M> {
  const ended: LifecycleState = {
    ...state,
    phase: "ended",
    timers: [],
    delivery: { status: "pending", attempts: 1, frozenAt: context.now },
  };

  return { ...unchanged<M>(awaitingAttempt(ended, context.now)), warnings, deliver: true };
}

/** The wait before the attempt after this one: 2 s, doubling up to 8 s (D27). */
function retryWait(attempts: number): number {
  return Math.min(deliveryRetryMaxMs, deliveryRetryFirstMs * 2 ** (attempts - 1));
}

/**
 * The attempt now recorded goes out after this pass's write. Its `DeliveryRetry` timer falls due
 * when the next attempt would, had this one failed at its bound, and no later than the limit: an
 * attempt lost with the Runtime is then sent again on D27's schedule, and an outcome that does
 * arrive moves or clears the timer first.
 */
function awaitingAttempt(state: LifecycleState, now: number): LifecycleState {
  const delivery = state.delivery;

  if (delivery === null) return state;

  const dueAt = Math.min(
    now + deliveryAttemptMs + retryWait(delivery.attempts),
    delivery.frozenAt + deliveryLimitMs,
  );

  return withTimer(
    state,
    LifecycleTimer.cases.DeliveryRetry.make({ attempt: delivery.attempts + 1 }),
    dueAt,
  );
}

/**
 * What one delivery attempt came to (D27): delivered, refused for good (blocked), or failed for
 * now, when the next attempt waits on a `DeliveryRetry` timer unless it would fall 30 s or more
 * after the result froze (expired).
 */
function deliveryOutcome<M>(
  state: LifecycleState,
  answer: DeliveryAnswer,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const delivery = state.delivery;

  if (
    state.phase !== "ended" ||
    delivery?.status !== "pending" ||
    answer.attempt !== delivery.attempts
  )
    return unchanged(state);
  const settled = withoutTimer(state, "DeliveryRetry");

  switch (answer.outcome) {
    case "delivered":
      return unchanged({
        ...settled,
        phase: "delivered",
        delivery: { ...delivery, status: "delivered" },
      });
    case "permanent_refusal":
      return unchanged({ ...settled, delivery: { ...delivery, status: "blocked" } });
    case "temporary_failure": {
      const retryAt = context.now + retryWait(delivery.attempts);

      if (retryAt >= delivery.frozenAt + deliveryLimitMs)
        return unchanged({ ...settled, delivery: { ...delivery, status: "expired" } });

      return unchanged(
        withTimer(
          settled,
          LifecycleTimer.cases.DeliveryRetry.make({ attempt: delivery.attempts + 1 }),
          retryAt,
        ),
      );
    }
  }
}

/** Delivers the frozen result again as the given attempt, unless its time has run out (D27). */
function attemptDelivery<M>(
  state: LifecycleState,
  attempt: number,
  context: LifecycleContext,
): LifecycleOutput<M> {
  const delivery = state.delivery;

  if (state.phase !== "ended" || delivery?.status !== "pending") return unchanged(state);

  if (context.now >= delivery.frozenAt + deliveryLimitMs)
    return unchanged({
      ...withoutTimer(state, "DeliveryRetry"),
      delivery: { ...delivery, status: "expired" },
    });

  return {
    ...unchanged<M>(
      awaitingAttempt({ ...state, delivery: { ...delivery, attempts: attempt } }, context.now),
    ),
    deliver: true,
  };
}

/**
 * A restart (D14, D21). Starting or live, the Run ends; closing, it ends early with the reason
 * kept. In Ending, a fresh Performer knows only the handle: what needs the lost playback state
 * (cancelling the reply, stopping output) is settled as uncertain, which leaves no warning, as
 * in package 7, and the rest (settling the last answer, discarding later input, releasing) goes
 * again as the next attempt, for the fresh Performer to answer from what the handle keeps (R12).
 * After the end, the frozen result is delivered again.
 */
function restarted<M>(state: LifecycleState, context: LifecycleContext): LifecycleOutput<M> {
  switch (state.phase) {
    case "ending": {
      const lostWithPlayback = (attempt: AttemptRecord): boolean =>
        attempt.status === "sent" &&
        (attempt.operation === "cancel_reply" || attempt.operation === "stop_output");

      const uncertain = state.attempts.filter(lostWithPlayback);

      const attempts = state.attempts.map((attempt) =>
        lostWithPlayback(attempt)
          ? { ...attempt, status: "failed" as const }
          : attempt.status === "sent"
            ? { ...attempt, attempts: attempt.attempts + 1 }
            : attempt,
      );

      const settled = afterSettling<M>(
        { ...state, attempts },
        uncertain.flatMap((attempt) => uncertainWarning(attempt.operation)),
        context,
      );

      return {
        ...settled,
        directives: attempts.filter((attempt) => attempt.status === "sent").map(directiveFor),
      };
    }

    case "ended":
      // An attempt in flight was lost with the Runtime; a retry already set keeps its time.
      return isArmed(state, "DeliveryRetry") || state.delivery === null
        ? unchanged(state)
        : attemptDelivery(state, state.delivery.attempts + 1, context);
    case "closing":
    case "delivered":
    case "live":
    case "starting":
      return endFromAnyPhase(state, { kind: "restart" }, { kind: "restart" }, context);
  }
}

function withTimer(state: LifecycleState, body: LifecycleTimer, at: number): LifecycleState {
  return {
    ...state,
    timers: [...state.timers.filter((timer) => timer.id !== body._tag), storedTimer(body, at)],
  };
}

function withoutTimer(state: LifecycleState, id: string): LifecycleState {
  return { ...state, timers: state.timers.filter((timer) => timer.id !== id) };
}

function isArmed(state: LifecycleState, tag: LifecycleTimerTag): boolean {
  return state.timers.some((timer) => timer.id === tag);
}

/**
 * The execution handle as the Run's own execution now holds it, which the pass writes (R12). An
 * execution that never became the Run's, such as one that connected after the Run began ending,
 * never changes it, and nothing does once the Run has ended.
 */
export function keepExecutionHandle(state: LifecycleState, handle: string | null): LifecycleState {
  if (
    handle === null ||
    handle === state.executionHandle ||
    !state.readiness.execution ||
    !beforeEnded(state.phase)
  )
    return state;

  return { ...state, executionHandle: handle };
}

/** The operation of the attempt still outstanding under this directive id, if any. */
export function outstandingOperation(
  state: LifecycleState,
  directiveId: string,
): AttemptRecord["operation"] | null {
  return (
    state.attempts.find(
      (attempt) => attempt.status === "sent" && directiveIdOf(attempt) === directiveId,
    )?.operation ?? null
  );
}

/** When the Lifecycle's timer of this type falls due, or null when it is not armed. */
export function timerAt(state: LifecycleState, tag: LifecycleTimerTag): number | null {
  return state.timers.find((timer) => timer.id === tag)?.at ?? null;
}

function unplayedOutput(playback: LifecyclePlayback): Readonly<{ outputId: string }> | null {
  return (
    playback.outputs.findLast((output) => output.stage !== "played" && output.stage !== "cut") ??
    null
  );
}
