/**
 * The reply modes (D7): who starts the reply when the participant stops speaking, each a
 * capability of its own, `automatic_reply` or `held_reply`. Every design requires at least one;
 * each step's reply mode is one its design requires, which the view's check enforces, since a
 * reply mode capability adds its value of the view's `replyMode` field (X10). A design requiring
 * only one uses it in every step.
 *
 * Piece: capabilities
 * Implements: D7
 * Plan: ../../../docs/plans/runtime-target-design.md#decisions
 */
import { automaticReply } from "./automaticReply.ts";
import type { AnyCapability } from "./capability.ts";
import { heldReply } from "./heldReply.ts";

const replyModes: readonly AnyCapability[] = [automaticReply, heldReply];

/** Whether the given capabilities include a reply mode, by name and version. */
export function requiresReplyMode(required: readonly AnyCapability[]): boolean {
  return required.some((capability) =>
    replyModes.some((mode) => mode.name === capability.name && mode.version === capability.version),
  );
}
