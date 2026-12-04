/**
 * The registered capabilities (D25), by name. A design's view type forbids every registered field
 * of a capability it does not require, so its types allow a capability's fields only when it
 * requires that capability. Registration is a type: test support may register a capability of
 * its own the same way.
 *
 * Piece: capabilities
 * Implements: D25
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import type { automaticReply } from "./automaticReply.ts";
import type { AnyCapability, ViewFieldNamesOf } from "./capability.ts";
import type { heldReply } from "./heldReply.ts";
import type { toolCalls } from "./toolCalls.ts";
import type { verbatimSentence } from "./verbatimSentence.ts";

export interface CapabilityRegistry {
  automatic_reply: typeof automaticReply;
  held_reply: typeof heldReply;
  tool_calls: typeof toolCalls;
  verbatim_sentence: typeof verbatimSentence;
}

/** Every registered capability's view field names. */
export type RegisteredViewFieldName = ViewFieldNamesOf<
  readonly CapabilityRegistry[keyof CapabilityRegistry][]
>;

/** The registered view fields the given capabilities do not add: a view may not carry them. */
export type ForbiddenViewFieldsOf<Caps extends readonly AnyCapability[]> = {
  readonly [K in Exclude<RegisteredViewFieldName, ViewFieldNamesOf<Caps>>]?: never;
};
