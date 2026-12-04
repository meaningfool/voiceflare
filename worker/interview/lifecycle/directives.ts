/**
 * Directives as the Lifecycle decides them, and Ending's attempt records. The closing directive
 * closes input and carries the farewell, played once the output in flight has finished (D5).
 * Ending's operations are chosen from the playback state and the stored facts, recorded before
 * they go out, and never repeated once done; each attempt has its own directive id, so an
 * outcome for one attempt never settles another (D14).
 *
 * Every warning an operation can leave is package 7's, under package 7's name (D22): what may
 * not be true when it failed, when its outcome is unknown, when the execution's own bound ran
 * out, and at Ending's cutoff, where what is still outstanding fails with package 7's timeout
 * warnings (D19). The execution's own result warnings go to the Record with its events.
 *
 * The union mirrors `executions/contract/directives.ts`, which this folder may not import; run/
 * hands these to Carry out and the compiler checks that the two agree.
 *
 * Piece: lifecycle
 * Implements: D5, D14, D19, D22, R12
 * Plan: ../../../docs/plans/runtime-target-design.md#vocabulary
 */
import type { RuntimeWarning } from "./endReasons.ts";

export type Farewell = Readonly<{ kind: "sentence"; text: string }> | Readonly<{ kind: "none" }>;

export type EndingOperation =
  | "cancel_reply"
  | "stop_output"
  | "settle_last_answer"
  | "discard_later_input"
  | "release_session";

export type Directive =
  | Readonly<{
      kind: "close_input";
      farewell: Farewell;
      closingOutputId: string | null;
    }>
  | Readonly<{
      kind: "ending_operation";
      directiveId: string;
      operation: EndingOperation;
      attempt: number;
      outputId: string | null;
    }>;

export type AttemptStatus = "sent" | "done" | "failed";

/** One of Ending's operations: recorded as sent in the same write that precedes sending it. */
export type AttemptRecord = Readonly<{
  operation: EndingOperation;
  outputId: string | null;
  status: AttemptStatus;
  attempts: number;
}>;

/** What the execution says of an operation, as the Lifecycle reads it. */
export type OperationOutcome = Readonly<{
  outcome: "done" | "failed" | "uncertain";
  timedOut: boolean;
  settlement: "settled" | "nothing_to_settle" | "ambiguous" | "transcription_failed" | null;
}>;

/** What the Lifecycle reads of the playback state; the execution's state is wider. */
export type LifecyclePlayback = Readonly<{
  outputs: readonly Readonly<{
    outputId: string;
    stage: "requested" | "started" | "ended" | "played" | "cut";
  }>[];
  audioPlaying: boolean;
}>;

type Warnings = Readonly<Record<EndingOperation, readonly RuntimeWarning[]>>;

/** Package 7's terminal warning of each operation: what may not be true when it failed. */
const failureWarnings = {
  cancel_reply: ["post_end_output_leaked"],
  stop_output: ["post_end_output_leaked"],
  settle_last_answer: ["final_input_may_be_incomplete"],
  discard_later_input: ["post_end_input_leaked"],
  release_session: ["session_release_failed"],
} as const satisfies Warnings;

/**
 * When the execution cannot say whether the operation took effect, as after a restart: package
 * 7 warns only for the release and for a last answer there was input to settle
 * (`updateEffectOutcome` in `worker/runtime/conversationEnd.ts`); an uncertain cancel, stop or
 * discard leaves no warning of its own.
 */
const uncertainWarnings = {
  cancel_reply: [],
  stop_output: [],
  settle_last_answer: ["final_input_may_be_incomplete"],
  discard_later_input: [],
  release_session: ["session_release_uncertain"],
} as const satisfies Warnings;

/** At Ending's cutoff (D19): package 7's timeout warnings for what is still outstanding. */
const cutoffWarnings = {
  ...failureWarnings,
  release_session: ["session_close_unconfirmed"],
} as const satisfies Warnings;

export function outcomeWarnings(
  operation: EndingOperation,
  reported: OperationOutcome,
): readonly RuntimeWarning[] {
  const warnings: RuntimeWarning[] = [];

  if (reported.outcome === "failed") warnings.push(...failureWarnings[operation]);

  // An uncertain settlement warns only when the execution knew of input left to settle.
  if (reported.outcome === "uncertain" && reported.settlement !== "nothing_to_settle")
    warnings.push(...uncertainWarnings[operation]);

  if (reported.timedOut && operation === "release_session")
    warnings.push("session_release_timed_out");

  if (reported.settlement === "ambiguous") warnings.push("ambiguous_final_activity");

  if (reported.settlement === "transcription_failed")
    warnings.push("participant_transcription_failed");

  return warnings;
}

export function failureWarning(operation: EndingOperation): readonly RuntimeWarning[] {
  return failureWarnings[operation];
}

export function uncertainWarning(operation: EndingOperation): readonly RuntimeWarning[] {
  return uncertainWarnings[operation];
}

/** The cutoff's warnings: the drain timed out, and each outstanding operation's own. */
export function cutoffWarning(outstanding: readonly AttemptRecord[]): readonly RuntimeWarning[] {
  if (outstanding.length === 0) return [];

  return ["drain_timed_out", ...outstanding.flatMap(({ operation }) => cutoffWarnings[operation])];
}

/**
 * Whether an execution is involved: none was asked to connect (or the request died with a
 * restart), one was asked and has not connected yet, or one is connected.
 */
export type Connection = "none" | "requested" | "connected";

/**
 * Ending's operations for this Run, in the order they go out: cancel the reply still being
 * produced, stop audio still playing, settle the last answer, discard later input, release the
 * session. The last answer is settled even when closing already closed input, so its outcome is
 * known before the result freezes. An execution asked to connect that has not yet connected is
 * still released, since it may connect later.
 */
export function chooseEndingOperations(
  connection: Connection,
  playback: LifecyclePlayback,
): readonly AttemptRecord[] {
  if (connection === "none") return [];

  if (connection === "requested") return [sentAttempt("release_session", null)];

  const producing = playback.outputs.findLast(
    (output) => output.stage === "requested" || output.stage === "started",
  );

  const operations: Readonly<{ operation: EndingOperation; outputId: string | null }>[] = [];

  if (producing !== undefined)
    operations.push({ operation: "cancel_reply", outputId: producing.outputId });

  if (playback.audioPlaying) operations.push({ operation: "stop_output", outputId: null });
  operations.push(
    { operation: "settle_last_answer", outputId: null },
    { operation: "discard_later_input", outputId: null },
    { operation: "release_session", outputId: null },
  );

  return operations.map(({ operation, outputId }) => sentAttempt(operation, outputId));
}

export function sentAttempt(operation: EndingOperation, outputId: string | null): AttemptRecord {
  return { operation, outputId, status: "sent", attempts: 1 };
}

/** The directive id of an attempt: its operation and its attempt number. */
export function directiveIdOf(attempt: AttemptRecord): string {
  return `ending:${attempt.operation}#${String(attempt.attempts)}`;
}

export function directiveFor(attempt: AttemptRecord): Directive {
  return {
    kind: "ending_operation",
    directiveId: directiveIdOf(attempt),
    operation: attempt.operation,
    attempt: attempt.attempts,
    outputId: attempt.outputId,
  };
}

/** A release for an execution that connected after the Run ended: no attempt record remains. */
export const lateRelease: Directive = {
  kind: "ending_operation",
  directiveId: "late:release_session#1",
  operation: "release_session",
  attempt: 1,
  outputId: null,
};
