/**
 * Every event of a Run, composed here from the pieces that produce them: driver events from the
 * execution contract, and the browser's, the clock's and the Runtime's own, which run/ declares,
 * with how much of an output the execution cut was delivered, which its Carry out reports and the
 * pass hands the Design as an event of its own. Every event enters the inbox. The clock delivers one kind of
 * event, timer fired, carrying the timer its owner set, unchanged. The browser reports its
 * presence, saying whether the participant's media is present. The route table names the
 * stages each event visits, by its route key: its kind, and for a timer its owner and, for the
 * Lifecycle's, its type.
 *
 * Piece: run
 * Implements: none
 */
import { driverEventKinds, type DriverEvent } from "../executions/contract/events.ts";
import type { CutDelivery } from "../executions/contract/performer.ts";
import type { PerformerTimerValue } from "../executions/contract/timers.ts";
import type { StopCause } from "../lifecycle/endReasons.ts";
import type { DeliveryAnswer, FiredLifecycleTimer } from "../lifecycle/lifecycle.ts";
import { lifecycleTimerTags, type LifecycleTimerTag } from "../lifecycle/timers.ts";

type BrowserEvent =
  | Readonly<{ source: "browser"; kind: "browser_audio_ready" }>
  /** A Stop, with the end reason of the request that asked for it. */
  | Readonly<{ source: "browser"; kind: "stop"; cause: StopCause }>
  /** The browser is still there; `mediaPresent` says whether the participant's media is. */
  | Readonly<{ source: "browser"; kind: "browser_presence_report"; mediaPresent: boolean }>;

/** A Design's timer as the clock holds it: its body is the design's own, opaque here. */
export type FiredDesignTimer = Readonly<{ id: string; owner: "design"; body: unknown }>;

export type FiredPerformerTimer = PerformerTimerValue & Readonly<{ owner: "performer" }>;

/** A timer as its owner set it: an id, the owner and a body of the owner's type. */
type FiredTimer = FiredLifecycleTimer | FiredDesignTimer | FiredPerformerTimer;

/** The one clock's one kind of event. */
export type ClockEvent = Readonly<{ source: "clock"; kind: "timer_fired"; timer: FiredTimer }>;

/**
 * How much of an output the execution cut was delivered, as its Carry out reported it in the pass
 * that cut it: a Design-only event, which the pass puts at the front of the inbox, ahead of what
 * waits there, and which no Translate sees.
 */
export type DeliveryEvent = Readonly<{ source: "execution"; kind: "output_delivery_cut" }> &
  CutDelivery;

type RuntimeEvent =
  /** The delivery driver's answer for the attempt it names. */
  | (Readonly<{ source: "runtime"; kind: "delivery_outcome" }> & DeliveryAnswer)
  | Readonly<{ source: "runtime"; kind: "restart" }>;

export type RunEvent = DriverEvent | DeliveryEvent | BrowserEvent | ClockEvent | RuntimeEvent;

/** Events that arrive from outside the Run without passing through Translate. */
export type OutsideEvent = BrowserEvent | RuntimeEvent;

/** What the route table routes by: the kind, or for a timer its owner and the Lifecycle's type. */
export type RouteKey =
  | Exclude<RunEvent["kind"], "timer_fired">
  | "timer_fired:performer"
  | "timer_fired:design"
  | `timer_fired:lifecycle:${LifecycleTimerTag}`;

/** Every route key, as data, so the route table can be checked against it. */
const routeKeys = [
  ...driverEventKinds,
  "output_delivery_cut",
  "browser_audio_ready",
  "stop",
  "browser_presence_report",
  "delivery_outcome",
  "restart",
  "timer_fired:performer",
  "timer_fired:design",
  ...lifecycleTimerTags.map((tag) => `timer_fired:lifecycle:${tag}` as const),
] as const;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that the list above names exactly the route keys. */
void (true satisfies Same<RouteKey, (typeof routeKeys)[number]>);

/** An event's route key: its row depends on the timer's owner and type. */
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
