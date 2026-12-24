/**
 * The route table: the one table saying which stages each kind of event visits. `keys` names
 * the route keys each row covers: an event's kind, and for a timer fired its owner and, for the
 * Lifecycle's, its type. A Performer's timer goes to Translate, which turns it into the
 * event its type names, and that event's row routes the rest of the pass. The pass reads every
 * column from here and nowhere else; the events the Design and the Lifecycle hear are derived
 * from the table, and the compiler checks them against what those pieces declare. The Design
 * column applies only while the Run is live.
 *
 * Piece: run
 * Implements: none
 */
import type { RouteKey } from "./events.ts";

const performerTimer =
  "becomes a provider failure (`Wait`), the final output played (`PlaybackEnd`) or the input gate opened (`GateOpen`)";

const asTranslated = "as that event's row";

type TranslateCell = "driver's only" | "yes" | typeof performerTimer | "–";

type DesignCell =
  | "yes"
  | "unless ignored"
  | "if offered and not cut"
  | "may propose `close`"
  | typeof asTranslated
  | "–";

type LifecycleCell =
  | "goes live when all are in"
  | "applies the proposal"
  | "yes"
  | typeof asTranslated
  | "–";

type CarryOutCell =
  | "releases the opening moves"
  | "automatic reply, unless replies are gated"
  | "cuts the output if interruption is allowed"
  | "answers the call"
  | "fresh, if not yet ended"
  | "yes"
  | typeof asTranslated
  | "–";

type RecordCell = "yes";

export type Route = Readonly<{
  event: string;
  keys: readonly RouteKey[];
  translate: TranslateCell;
  design: DesignCell;
  lifecycle: LifecycleCell;
  carryOut: CarryOutCell;
  record: RecordCell;
}>;

const routeTable = [
  {
    event: "Browser audio ready (browser); execution connected (driver)",
    keys: ["browser_audio_ready", "execution_connected"],
    translate: "driver's only",
    design: "–",
    lifecycle: "goes live when all are in",
    carryOut: "releases the opening moves",
    record: "yes",
  },
  {
    event: "Participant turn ended; participant text final (driver)",
    keys: ["participant_turn_ended", "participant_text_final"],
    translate: "yes",
    design: "unless ignored",
    lifecycle: "applies the proposal",
    carryOut: "automatic reply, unless replies are gated",
    record: "yes",
  },
  {
    event: "Participant words heard, before their commit (driver)",
    keys: ["participant_words_heard"],
    translate: "yes",
    design: "–",
    lifecycle: "–",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Output words produced, before the output's end (driver)",
    keys: ["output_words_produced"],
    translate: "yes",
    design: "–",
    lifecycle: "–",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Output text final, before the output's end (driver)",
    keys: ["output_text_final"],
    translate: "yes",
    design: "–",
    lifecycle: "–",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Participant started speaking (driver)",
    keys: ["participant_started_speaking"],
    translate: "yes",
    design: "–",
    lifecycle: "yes",
    carryOut: "cuts the output if interruption is allowed",
    record: "yes",
  },
  {
    event: "Tool call; output started or ended (driver)",
    keys: ["tool_call", "output_started", "output_ended"],
    translate: "yes",
    design: "if offered and not cut",
    lifecycle: "applies the proposal",
    carryOut: "answers the call",
    record: "yes",
  },
  {
    event:
      "Output delivery cut: how much of an output Carry out cut was delivered (execution, at the inbox's front)",
    keys: ["output_delivery_cut"],
    translate: "–",
    design: "yes",
    lifecycle: "applies the proposal",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Observation result, for the observation awaited (driver)",
    keys: ["observation_result"],
    translate: "yes",
    design: "yes",
    lifecycle: "applies the proposal",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Acknowledgement for a running procedure (driver)",
    keys: ["acknowledgement"],
    translate: "yes",
    design: "–",
    lifecycle: "–",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Output audio complete, ahead of its playback; input gate opened (driver)",
    keys: ["output_audio_complete", "input_gate_opened"],
    translate: "yes",
    design: "–",
    lifecycle: "–",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Outcome of an Ending operation (driver)",
    keys: ["ending_operation_outcome"],
    translate: "yes",
    design: "–",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Usage reported (driver)",
    keys: ["usage_reported"],
    translate: "yes",
    design: "–",
    lifecycle: "–",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Provider failure, connection lost (driver)",
    keys: ["provider_failure", "connection_lost"],
    translate: "yes",
    design: "–",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Final output played, while closing (driver)",
    keys: ["output_played"],
    translate: "yes",
    design: "–",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Output cut by the provider (driver)",
    keys: ["output_cut"],
    translate: "yes",
    design: "–",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Timer fired, a Performer's (clock)",
    keys: ["timer_fired:performer"],
    translate: performerTimer,
    design: asTranslated,
    lifecycle: asTranslated,
    carryOut: asTranslated,
    record: "yes",
  },
  {
    event: "Stop, with its cause (browser, or the application that started the Run)",
    keys: ["stop"],
    translate: "–",
    design: "–",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Browser presence report (browser)",
    keys: ["browser_presence_report"],
    translate: "–",
    design: "–",
    lifecycle: "yes",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Timer fired, the Lifecycle's `TimeLimit` (clock)",
    keys: ["timer_fired:lifecycle:TimeLimit"],
    translate: "–",
    design: "may propose `close`",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event:
      "Timer fired, the Lifecycle's `Starting`, `PresenceGrace`, `SilenceLimit`, `ClosingCutoff`, `MarginEnd`, `EndingCutoff` (clock)",
    keys: [
      "timer_fired:lifecycle:Starting",
      "timer_fired:lifecycle:PresenceGrace",
      "timer_fired:lifecycle:SilenceLimit",
      "timer_fired:lifecycle:ClosingCutoff",
      "timer_fired:lifecycle:MarginEnd",
      "timer_fired:lifecycle:EndingCutoff",
    ],
    translate: "–",
    design: "–",
    lifecycle: "yes",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Timer fired, the Lifecycle's `DeliveryRetry` (clock)",
    keys: ["timer_fired:lifecycle:DeliveryRetry"],
    translate: "–",
    design: "–",
    lifecycle: "yes",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Timer fired, the Design's (clock)",
    keys: ["timer_fired:design"],
    translate: "–",
    design: "yes",
    lifecycle: "applies the proposal",
    carryOut: "yes",
    record: "yes",
  },
  {
    event: "Delivery outcome (Runtime)",
    keys: ["delivery_outcome"],
    translate: "–",
    design: "–",
    lifecycle: "yes",
    carryOut: "–",
    record: "yes",
  },
  {
    event: "Restart (Runtime)",
    keys: ["restart"],
    translate: "–",
    design: "–",
    lifecycle: "yes",
    carryOut: "fresh, if not yet ended",
    record: "yes",
  },
] as const satisfies readonly Route[];

type Row = (typeof routeTable)[number];

/** The route keys the Design may hear while live: every row whose Design cell names a hearing. */
export type DesignHeardKey = Extract<
  Row,
  { design: Exclude<DesignCell, "–" | typeof asTranslated> }
>["keys"][number];

/** The route keys the Lifecycle handles as events, rather than through the proposal. */
export type LifecycleHeardKey = Extract<
  Row,
  { lifecycle: "yes" | "goes live when all are in" }
>["keys"][number];

/** The row for a route key: the first row whose `keys` name it. */
export function routeFor(key: RouteKey): Route {
  const route = routeTable.find((row): row is Row =>
    row.keys.some((candidate) => candidate === key),
  );

  if (route === undefined) throw new Error(`no route for ${key}`);

  return route;
}

/** Whether the Design hears an event of this row, while live. */
export function designHears(route: Route): boolean {
  return route.design !== "–" && route.design !== asTranslated;
}

/** Whether the Lifecycle handles an event of this row as its own. */
export function lifecycleHears(route: Route): boolean {
  return route.lifecycle === "yes" || route.lifecycle === "goes live when all are in";
}
