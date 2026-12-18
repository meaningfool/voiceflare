/**
 * The Lifecycle's timers: one typed value per hard deadline it sets on the one clock, as an
 * Effect `Schema` tagged union it matches exhaustively. They are stored with the Lifecycle, so
 * they go through the union's codec: a stored timer holds its body in the encoded form, and the
 * Lifecycle decodes it when it fires. At most one timer of each type is armed at a time; its id
 * is its type. The clock reads when each falls due and never interprets one.
 *
 * Piece: lifecycle
 * Implements: none
 */
import { Schema } from "effect";

export const LifecycleTimer = Schema.TaggedUnion({
  /** The execution connects, then browser audio is ready, within their bounds. */
  Starting: {},
  /** The presence deadline, renewed by browser presence reports. */
  PresenceGrace: {},
  /** The silence limit the Start set, cleared when the participant first starts speaking. */
  SilenceLimit: {},
  /** The Run's time limit, which the Design hears first. */
  TimeLimit: {},
  /** The closing's hard deadline, from the declared allowance. */
  ClosingCutoff: {},
  /** The margin after the final output played. */
  MarginEnd: {},
  /** Ending's cutoff. */
  EndingCutoff: {},
  /** The next delivery of the frozen result, as its attempt number. */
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
  "SilenceLimit",
  "TimeLimit",
  "ClosingCutoff",
  "MarginEnd",
  "EndingCutoff",
  "DeliveryRetry",
] as const satisfies readonly LifecycleTimerTag[];

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the list above names exactly the union's types. */
void (true satisfies Same<LifecycleTimerTag, (typeof lifecycleTimerTags)[number]>);
