/**
 * The inbox, as an explicit queue. Every event enters it: raw driver messages and events
 * from the browser and the Runtime wait in arrival order; the clock's due items are taken
 * from the clock. One entry per pass. When one raw message held several events, the others wait
 * at the front and are taken first; then overdue timers, earliest first; then the
 * next outside event. A restart is the exception: it comes before any deadline that fell due
 * while the Runtime was down. Each waiting event keeps the raw message it was translated
 * from, so its pass can name the message it handled. How much of an output Carry out cut was
 * delivered waits at the very front, ahead of what was already waiting there, so the Design hears
 * of the cut before the rest of the message that caused it.
 *
 * Piece: run
 * Implements: none
 */
import type { DriverEvent } from "../executions/contract/events.ts";
import type { StoredTimer } from "../lifecycle/timers.ts";
import { clearTimer, dueItems, type Clock } from "./clock.ts";
import type { ClockEvent, DeliveryEvent, OutsideEvent } from "./events.ts";

export type InboxItem<Raw> =
  | Readonly<{ kind: "raw"; raw: Raw }>
  | Readonly<{ kind: "event"; event: OutsideEvent }>;

/**
 * An event already translated, waiting for its own pass, with the raw message it came from; null
 * for one of the Performer's timers, and for what Carry out reported of an output it cut.
 */
type Waiting<Raw> = Readonly<{ event: DriverEvent | DeliveryEvent; from: Raw | null }>;

export type Inbox<Raw> = Readonly<{
  /** Events already translated from a raw message, waiting for their own pass. */
  front: readonly Waiting<Raw>[];
  queue: readonly InboxItem<Raw>[];
}>;

/** What one pass handles. */
export type PassEntry<Raw> =
  | Readonly<{ kind: "raw"; raw: Raw }>
  | (Readonly<{ kind: "translated" }> & Waiting<Raw>)
  | Readonly<{ kind: "event"; event: OutsideEvent | ClockEvent }>;

export type Taken<Raw> = Readonly<{ entry: PassEntry<Raw>; inbox: Inbox<Raw>; clock: Clock }>;

export function emptyInbox<Raw>(): Inbox<Raw> {
  return { front: [], queue: [] };
}

export function enqueue<Raw>(inbox: Inbox<Raw>, item: InboxItem<Raw>): Inbox<Raw> {
  return { ...inbox, queue: [...inbox.queue, item] };
}

export function waitAtFront<Raw>(
  inbox: Inbox<Raw>,
  events: readonly (DriverEvent | DeliveryEvent)[],
  from: Raw | null,
): Inbox<Raw> {
  return { ...inbox, front: [...events.map((event) => ({ event, from })), ...inbox.front] };
}

export function takeNext<Raw>(
  inbox: Inbox<Raw>,
  clock: Clock,
  stored: readonly StoredTimer[],
  now: number,
): Taken<Raw> | null {
  const [waiting, ...stillWaiting] = inbox.front;

  if (waiting !== undefined)
    return {
      entry: { kind: "translated", ...waiting },
      inbox: { ...inbox, front: stillWaiting },
      clock,
    };
  const [next, ...rest] = inbox.queue;

  if (next?.kind === "event" && next.event.kind === "restart")
    return { entry: next, inbox: { ...inbox, queue: rest }, clock };
  const [due] = dueItems(clock, stored, now);

  if (due !== undefined)
    return {
      entry: { kind: "event", event: due.event },
      inbox,
      clock: due.held === null ? clock : clearTimer(clock, due.held.timer.owner, due.held.timer.id),
    };

  if (next === undefined) return null;

  return { entry: next, inbox: { ...inbox, queue: rest }, clock };
}
