/**
 * The one clock (R11). Every timer is a typed value its owner set: the Lifecycle's are stored
 * with the Lifecycle, the Design's and the Performer's are held here in memory and never stored.
 * When one falls due, the clock delivers one kind of event, timer fired, carrying the timer
 * unchanged; it reads only when each falls due and never interprets one (D26). No timer changes
 * Run or interview state except as that event through the inbox.
 *
 * Piece: run
 * Implements: R11, R12, D26
 * Plan: ../../../docs/plans/runtime-target-design.md#rules
 */
import type { StoredTimer } from "../lifecycle/timers.ts";
import type { ClockEvent, FiredDesignTimer, FiredPerformerTimer } from "./events.ts";

/** A timer held in memory: the Design's or a Performer's. */
export type MemoryTimer = Readonly<{ at: number; timer: FiredDesignTimer | FiredPerformerTimer }>;

/** In-memory timers only; the Lifecycle's are read from stored state. */
export type Clock = Readonly<{ timers: readonly MemoryTimer[] }>;

export const idleClock: Clock = { timers: [] };

/** Sets a timer, replacing one of the same owner and id. */
export function setTimer(clock: Clock, timer: MemoryTimer): Clock {
  return {
    timers: [...clearTimer(clock, timer.timer.owner, timer.timer.id).timers, timer],
  };
}

export function clearTimer(clock: Clock, owner: MemoryTimer["timer"]["owner"], id: string): Clock {
  return {
    timers: clock.timers.filter((held) => held.timer.owner !== owner || held.timer.id !== id),
  };
}

/** The clock without any of one owner's timers: the Design's, when it is dropped (D4). */
export function withoutOwner(clock: Clock, owner: MemoryTimer["timer"]["owner"]): Clock {
  return { timers: clock.timers.filter((held) => held.timer.owner !== owner) };
}

export type DueItem = Readonly<{ at: number; event: ClockEvent; held: MemoryTimer | null }>;

/**
 * Everything due at `now`, earliest first; a stored timer before one in memory due with it, and
 * stored timers due together in the order the Lifecycle stores them.
 */
export function dueItems(
  clock: Clock,
  stored: readonly StoredTimer[],
  now: number,
): readonly DueItem[] {
  return allItems(clock, stored)
    .filter((item) => item.at <= now)
    .sort((left, right) => left.at - right.at || rank(left) - rank(right));
}

/** When the clock next has something to deliver, or null when nothing is set. */
export function nextDueAt(clock: Clock, stored: readonly StoredTimer[]): number | null {
  const times = allItems(clock, stored).map((item) => item.at);

  return times.length === 0 ? null : Math.min(...times);
}

function allItems(clock: Clock, stored: readonly StoredTimer[]): readonly DueItem[] {
  return [
    ...stored.map(({ id, at, body }): DueItem => ({
      at,
      event: { source: "clock", kind: "timer_fired", timer: { id, owner: "lifecycle", body } },
      held: null,
    })),
    ...clock.timers.map((held): DueItem => ({
      at: held.at,
      event: { source: "clock", kind: "timer_fired", timer: held.timer },
      held,
    })),
  ];
}

function rank(item: DueItem): number {
  return item.held === null ? 0 : 1;
}
