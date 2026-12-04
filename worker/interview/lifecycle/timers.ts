/**
 * The Lifecycle's timers (D26): one typed value per hard deadline it sets on the one clock, as an
 * Effect `Schema` tagged union it matches exhaustively. They are stored with the Lifecycle, so
 * they go through the union's codec: a stored timer holds its body in the encoded form, and the
 * Lifecycle decodes it when it fires. At most one timer of each type is armed at a time; its id
 * is its type. The clock reads when each falls due and never interprets one (R11).
 *
 * Piece: lifecycle
 * Implements: D26, R11, D27
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import { Schema } from "effect";

export const LifecycleTimer = Schema.TaggedUnion({
  /** The execution connects, then browser audio is ready, within package 7's bounds (D20). */
  Starting: {},
  /** The presence deadline, renewed by browser presence reports (D20). */
  PresenceGrace: {},
  /** The interview time limit, which the Design hears first (D6). */
  TimeLimit: {},
  /** The closing's hard deadline, from the declared allowance (R8). */
  ClosingCutoff: {},
  /** The margin after the final output played (D18). */
  MarginEnd: {},
  /** Ending's cutoff (D19). */
  EndingCutoff: {},
  /** The next delivery of the frozen result, as its attempt number (D27). */
  DeliveryRetry: { attempt: Schema.Int },
});

export type LifecycleTimer = typeof LifecycleTimer.Type;

export type LifecycleTimerTag = LifecycleTimer["_tag"];

/** A Lifecycle timer's body as stored: the codec's encoded form. */
export type StoredTimerBody = typeof LifecycleTimer.Encoded;

/** A Lifecycle timer as stored with the Run: its id, when it falls due, and its encoded body. */
export type StoredTimer = Readonly<{ id: string; at: number; body: StoredTimerBody }>;

const encodeTimer = Schema.encodeSync(LifecycleTimer);
const decodeTimer = Schema.decodeSync(LifecycleTimer);

/** A timer to store: its body through the codec, its id its type. */
export function storedTimer(body: LifecycleTimer, at: number): StoredTimer {
  return { id: body._tag, at, body: encodeTimer(body) };
}

/** A stored timer's body, decoded for the Lifecycle to match. */
export function timerBody(stored: Pick<StoredTimer, "body">): LifecycleTimer {
  return decodeTimer(stored.body);
}

/** Every Lifecycle timer type, as data, so run/ can list the route keys. */
export const lifecycleTimerTags = [
  "Starting",
  "PresenceGrace",
  "TimeLimit",
  "ClosingCutoff",
  "MarginEnd",
  "EndingCutoff",
  "DeliveryRetry",
] as const satisfies readonly LifecycleTimerTag[];

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the list above names exactly the union's types. */
export const lifecycleTimerTagsAreComplete = true satisfies Same<
  LifecycleTimerTag,
  (typeof lifecycleTimerTags)[number]
>;
