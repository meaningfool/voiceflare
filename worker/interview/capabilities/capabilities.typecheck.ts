/**
 * Compile-time cases for capabilities: a design's types allow a capability's fields and
 * sources only when it requires that capability, inside the design's own functions, where an
 * object literal's extra fields are not otherwise caught. Typechecking the tests fails if any of
 * these becomes expressible. Each case is labelled with the identifier it proves.
 *
 * Piece: capabilities (type cases)
 * Implements: none
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { noTimers, propose, Schema, type Design } from "../designs/api/design.ts";
import { automaticReply } from "./automaticReply.ts";
import { markerCapability } from "./marker.testing.ts";
import { toolCalls } from "./toolCalls.ts";

const automatic = [automaticReply] as const;

const base: Design<null, null, typeof automatic> = {
  name: "<design>",
  input: { version: "<design>/test", schema: Schema.Null },
  declarations: {
    requires: automatic,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: () => 60_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({ state: null, opening: [] }),
  on: (state) => ({ state, proposal: propose() }),
  view: () => ({ stepLabel: "<step>", instructions: "<instructions>", replyMode: "automatic" }),
};

// D25 · a design's view carries tools only when it requires tool_calls
export const toolsWithoutToolCalls: typeof base = {
  ...base,
  // @ts-expect-error The design does not require tool_calls.
  view: () => ({ ...base.view(null, null), tools: [] }),
};

// D25 · a design that requires tool_calls gives each view its tools
export const toolCallsWithoutTools: Design<null, null, readonly [typeof toolCalls]> = {
  ...base,
  declarations: { ...base.declarations, requires: [toolCalls] },
  // @ts-expect-error The tools field is missing.
  view: () => ({ stepLabel: "<step>", instructions: "<instructions>" }),
};

// D25 · a design's step is held only when it requires held_reply
export const heldWithoutHeldReply: typeof base = {
  ...base,
  // @ts-expect-error The design does not require held_reply.
  view: () => ({ stepLabel: "<step>", instructions: "<instructions>", replyMode: "held" }),
};

// D25 · a design speaks a verbatim sentence only when it requires verbatim_sentence
export const sentenceWithoutCapability: typeof base = {
  ...base,
  on: (state) => ({
    state,
    // @ts-expect-error The design does not require verbatim_sentence.
    proposal: propose({
      kind: "speak",
      source: { kind: "sentence", text: "<sentence>" },
      inFlight: "cut",
    }),
  }),
};

// E7 · a design that does not require the test capability cannot set its field
export const markerWithoutCapability: typeof base = {
  ...base,
  // @ts-expect-error The design does not require the test capability.
  view: () => ({ ...base.view(null, null), marker: "<marker>" }),
};

// E7 · a design that requires the test capability sets its field
export const capabilityWithoutMarker: Design<null, null, readonly [typeof markerCapability]> = {
  ...base,
  declarations: { ...base.declarations, requires: [markerCapability] },
  // @ts-expect-error The marker field is missing.
  view: () => ({ stepLabel: "<step>", instructions: "<instructions>" }),
};
