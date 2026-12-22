import type { OrderedStepsInput as ApplicationInput } from "../../../shared/contracts/orderedStepsInput.ts";
import type { OrderedStepsInput } from "./input.ts";

// An application builds ordered steps' input from its own copy of the format
// (worker/shared/contracts/orderedStepsInput.ts), since applications do not import the core; this
// keeps that copy equal to the input the design's contract decodes.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const applicationInputContract: Same<ApplicationInput, OrderedStepsInput> = true;
