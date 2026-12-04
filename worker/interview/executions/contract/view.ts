/**
 * The view as an execution receives it: what the model should have now. Minimal by decision: two
 * base fields, the step label and the instructions with notes folded in; every other field comes
 * with a capability the design requires, and an execution reads it through that capability's
 * module (D7, D25). No history setting and no voice. Each view is checked against this base
 * schema plus the fields of the required capabilities, strictly, so a view carrying anything else
 * is a fault in custom code and fails the Run (X10).
 *
 * Piece: executions/contract
 * Implements: D7, X10
 * Plan: ../../../../docs/plans/runtime-target-design.md#decisions
 */
import { Schema } from "effect";
import { strictProblems, type ViewFieldSchemas } from "../../capabilities/capability.ts";

/** The base view: the step label and the instructions. */
export type BaseView = Readonly<{ stepLabel: string; instructions: string }>;

/** A view as an execution reads it: the base fields, and the capabilities' fields by name. */
export type View = BaseView & Readonly<Record<string, unknown>>;

const baseViewFields = {
  stepLabel: Schema.NonEmptyString,
  instructions: Schema.String,
};

/**
 * The problems with a view, checked against the base schema plus the given capability fields;
 * empty when it is valid.
 */
export function viewProblems<V extends BaseView>(
  view: V,
  capabilityFields: ViewFieldSchemas,
): readonly string[] {
  return strictProblems(Schema.Struct({ ...capabilityFields, ...baseViewFields }), view, "view");
}
