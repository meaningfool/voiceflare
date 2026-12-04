/**
 * `held_reply` (D25): in a step whose view says so, the execution starts no reply when the
 * participant stops speaking; the Design starts it with `speak`. It brings the value `held` of
 * the view's reply mode. An execution that offers it never replies on its own in such a step.
 *
 * Piece: capabilities
 * Implements: D25, D7
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { Schema } from "effect";
import type { Capability } from "./capability.ts";

export const heldReply: Capability<
  "held_reply",
  Readonly<{ replyMode: Schema.Literal<"held"> }>,
  null
> = {
  name: "held_reply",
  version: "1",
  view: { replyMode: Schema.Literal("held") },
  speak: null,
};
