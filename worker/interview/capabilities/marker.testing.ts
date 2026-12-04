/**
 * Test support: a capability that exists only for E7. It adds one view field, `marker`, and is
 * registered from here, so a design's types forbid the field unless it requires the capability.
 * No production execution offers it; the fake execution, which hands the provider the whole
 * view, offers it when a test adds it. Its design takes the field's value from its input.
 *
 * Piece: capabilities (test support)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#examples
 */
import { noTimers, propose, Schema, type Design } from "../designs/api/design.ts";
import { automaticReply } from "./automaticReply.ts";
import type { Capability } from "./capability.ts";

export const markerCapability: Capability<
  "test_marker",
  Readonly<{ marker: typeof Schema.NonEmptyString }>,
  null
> = {
  name: "test_marker",
  version: "1",
  view: { marker: Schema.NonEmptyString },
  speak: null,
};

declare module "./registry.ts" {
  interface CapabilityRegistry {
    test_marker: typeof markerCapability;
  }
}

export type MarkerInput = Readonly<{ instructions: string; marker: string }>;

const markerInput = Schema.Struct({ instructions: Schema.String, marker: Schema.String });

const marked = [automaticReply, markerCapability] as const;

/** A design that requires the test capability and sets its field from its input. */
export const markedDesign: Design<null, MarkerInput, typeof marked> = {
  name: "marked",
  input: { version: "marked/test", schema: markerInput },
  declarations: {
    requires: marked,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: () => 60_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({ state: null, opening: [] }),
  on: (state) => ({ state, proposal: propose() }),
  view: (_state, input) => ({
    stepLabel: "marked",
    instructions: input.instructions,
    marker: input.marker,
    replyMode: "automatic",
  }),
};

const automatic = [automaticReply] as const;

/**
 * The same design without the requirement. Its types forbid the field, so its view adds it the
 * way custom code can at run time, as an own property its type does not show.
 */
export const unmarkedDesign: Design<null, MarkerInput, typeof automatic> = {
  ...markedDesign,
  declarations: { ...markedDesign.declarations, requires: automatic },
  view: (_state, input) =>
    Object.defineProperty(
      { stepLabel: "unmarked", instructions: input.instructions, replyMode: "automatic" },
      "marker",
      { value: input.marker, enumerable: true },
    ),
};
