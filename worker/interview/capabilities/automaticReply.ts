/**
 * `automatic_reply` (D25): in a step whose view says so, the execution starts the reply when the
 * participant stops speaking, from the view the model already had (X1, D8). It brings the value
 * `automatic` of the view's reply mode.
 *
 * Piece: capabilities
 * Implements: D25, D7, X1
 * Plan: ../../../docs/plans/runtime-target-design.md#capabilities-and-the-execution-contract
 */
import { Schema } from "effect";
import type { Capability, FieldBag } from "./capability.ts";

export const automaticReply: Capability<
  "automatic_reply",
  Readonly<{ replyMode: Schema.Literal<"automatic"> }>,
  null
> = {
  name: "automatic_reply",
  version: "1",
  view: { replyMode: Schema.Literal("automatic") },
  speak: null,
};

/** Whether the execution starts the reply when the participant stops speaking in this view. */
export function repliesAutomatically(view: FieldBag): boolean {
  return view["replyMode"] === "automatic";
}
