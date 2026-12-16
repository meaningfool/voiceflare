/**
 * The conversation's transitions, as the host records them in its diagnostics
 * (`conversation.transition`), from the Lifecycle's state before a pass and after it, with the
 * design's step label at each: a move to another step while live, into the closing, and to the
 * Run's ending. A move to the ending is recorded whatever ended the Run: the participant's Stop,
 * the closing heard, cut or past its cap, a lost connection, a restart or any other cause, since
 * the Lifecycle alone decides when the Run begins to end (Invariant 6) and each execution reaches
 * it on events of its own. A pass that leaves the conversation where it stood records nothing, and
 * so does one from a position the host cannot name, as live after a restart, whose step the
 * Run's memory lost.
 *
 * Piece: host
 * Implements: none
 */
import type {
  ConversationPosition,
  ConversationTransitionEnd,
} from "../../shared/contracts/conversationRecords.ts";
import type { LifecycleState } from "../lifecycle/lifecycle.ts";
import { conversationPosition, hasBegunEnding } from "./outward.ts";

/** One `conversation.transition`: where the conversation stood, and where it went. */
type ConversationTransition = Readonly<{
  from: ConversationPosition;
  to: ConversationTransitionEnd;
}>;

/** The transition a pass made, from the Lifecycle's state and step label before it and after. */
export function conversationTransition(
  before: LifecycleState,
  stepBefore: string | null,
  after: LifecycleState,
  stepAfter: string | null,
): ConversationTransition | null {
  const from = conversationPosition(before, stepBefore);
  const to = conversationPosition(after, stepAfter);

  if (from === null) return null;

  if (to === null) return hasBegunEnding(after) ? { from, to: { phase: "ending" } } : null;

  if (from.phase === "live" && to.phase === "live")
    return from.step === to.step ? null : { from, to };

  return from.phase !== "closing" && to.phase === "closing" ? { from, to } : null;
}
