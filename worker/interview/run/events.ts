/**
 * Every event of a Run, composed here from the pieces that produce them: driver events from the
 * execution contract, task results from tasks/, and the browser's, the clock's and the Runtime's
 * own, which run/ declares. Every event enters the inbox (R1). The clock delivers one kind of
 * event, timer fired, carrying the timer its owner set, unchanged (D26). The browser reports its
 * presence, saying whether the participant's media is present (D20). The route table names the
 * stages each event visits, by its route key: its kind, and for a timer its owner and, for the
 * Lifecycle's, its type.
 *
 * Piece: run
 * Implements: R1, D26, D20
 * Plan: ../../../docs/plans/runtime-target-design.md#rules
 */
import { driverEventKinds, type DriverEvent } from "../executions/contract/events.ts";
import type { PerformerTimerValue } from "../executions/contract/timers.ts";
import type { StopCause } from "../lifecycle/endReasons.ts";
import type { DeliveryAnswer, FiredLifecycleTimer } from "../lifecycle/lifecycle.ts";
import { lifecycleTimerTags, type LifecycleTimerTag } from "../lifecycle/timers.ts";
import type { TaskEvent } from "../tasks/runner.ts";

export type BrowserEvent =
  | Readonly<{ source: "browser"; kind: "browser_audio_ready" }>
  /** A Stop, with the end reason package 7 gives the request that asked for it (D12). */
  | Readonly<{ source: "browser"; kind: "stop"; cause: StopCause }>
  /** The browser is still there; `mediaPresent` says whether the participant's media is (D20). */
  | Readonly<{ source: "browser"; kind: "browser_presence_report"; mediaPresent: boolean }>;

/** A Design's timer as the clock holds it: its body is the design's own, opaque here. */
export type FiredDesignTimer = Readonly<{ id: string; owner: "design"; body: unknown }>;

export type FiredPerformerTimer = PerformerTimerValue & Readonly<{ owner: "performer" }>;

/** A timer as its owner set it: an id, the owner and a body of the owner's type (D26). */
export type FiredTimer = FiredLifecycleTimer | FiredDesignTimer | FiredPerformerTimer;

/** The one clock's one kind of event (R11, D26). */
export type ClockEvent = Readonly<{ source: "clock"; kind: "timer_fired"; timer: FiredTimer }>;

export type RuntimeEvent =
  /** The delivery driver's answer for the attempt it names (D27). */
  | (Readonly<{ source: "runtime"; kind: "delivery_outcome" }> & DeliveryAnswer)
  | Readonly<{ source: "runtime"; kind: "restart" }>;

export type RunEvent = DriverEvent | BrowserEvent | ClockEvent | TaskEvent | RuntimeEvent;

/** Events that arrive from outside the Run without passing through Translate. */
export type OutsideEvent = BrowserEvent | TaskEvent | RuntimeEvent;

/** What the route table routes by: the kind, or for a timer its owner and the Lifecycle's type. */
export type RouteKey =
  | Exclude<RunEvent["kind"], "timer_fired">
  | "timer_fired:performer"
  | "timer_fired:design"
  | `timer_fired:lifecycle:${LifecycleTimerTag}`;

/** Every route key, as data, so the route table can be checked against it. */
export const routeKeys = [
  ...driverEventKinds,
  "browser_audio_ready",
  "stop",
  "browser_presence_report",
  "task_result",
  "delivery_outcome",
  "restart",
  "timer_fired:performer",
  "timer_fired:design",
  ...lifecycleTimerTags.map((tag) => `timer_fired:lifecycle:${tag}` as const),
] as const;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the list above names exactly the route keys. */
export const routeKeysAreComplete = true satisfies Same<RouteKey, (typeof routeKeys)[number]>;

/** An event's route key: its row depends on the timer's owner and type (D26). */
export function routeKeyOf(event: RunEvent): RouteKey {
  if (event.kind !== "timer_fired") return event.kind;
  const timer = event.timer;

  switch (timer.owner) {
    case "performer":
      return "timer_fired:performer";
    case "design":
      return "timer_fired:design";
    case "lifecycle":
      return `timer_fired:lifecycle:${timer.body._tag}`;
  }
}
