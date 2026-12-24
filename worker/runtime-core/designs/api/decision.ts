/**
 * A turn decision: what a design decided on one participant turn, as one closed record a Run
 * logs and never stores (`conversation.decision`). It names the step that was active, the turn's
 * number on it, whether a deterministic rule or an observation decided, the observed values when
 * one did, with the probability of `true` its decision model gave, and the outcome. It holds no
 * participant's words and no prompt text.
 *
 * - `turn` is the turn's number on its step: `0` for a re-ask of a prompt the participant never
 *   heard, the turns already used for a re-speak after a blank answer to a cut follow-up, and one
 *   more than the turns already used for a counted turn, so the first logs `1`.
 * - `outcome`: the step stays, the Run advances to the next step, the conversation finishes, or the
 *   step's unheard prompt is asked again.
 *
 * A design returns one with the step it decides it in (`DesignStep.decision`); the Run checks it
 * against this schema as it checks proposals, and a record outside it is a fault in custom code.
 *
 * Piece: designs/api
 * Implements: none
 */
import { Schema } from "effect";
import { strictProblems } from "./strict.ts";

/** A probability: finite, from 0 to 1. */
const probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const observedValue = Schema.Struct({
  value: Schema.Boolean,
  probability: Schema.optionalKey(probability),
});

/** The closed schema of a turn decision, as the Run checks it and its diagnostic log records it. */
export const decisionSchema = Schema.Struct({
  step: Schema.NonEmptyString,
  turn: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  source: Schema.Literals(["deterministic", "observation"]),
  observations: Schema.optionalKey(
    Schema.Struct({
      stepComplete: Schema.optionalKey(observedValue),
      wantsToStop: Schema.optionalKey(observedValue),
    }),
  ),
  outcome: Schema.Literals(["stay", "advance", "finish", "reask_unheard"]),
});

export type Decision = typeof decisionSchema.Type;

/** An observed boolean, as a decision records it. */
export type ObservedValue = typeof observedValue.Type;

/** The schema's problems with what custom code returned as a decision; empty when it is valid. */
export function decisionProblems(decision: Decision): readonly string[] {
  return strictProblems(decisionSchema, decision, "decision");
}
