import type { ProviderLedInput as ApplicationInput } from "../../../shared/contracts/providerLedInput.ts";
import type { ProviderLedInput } from "./design.ts";

// An application builds provider-led's input from its own copy of the format
// (worker/shared/contracts/providerLedInput.ts), since applications do not import the core; this
// keeps that copy equal to the input the design's contract decodes.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const applicationInputContract: Same<ApplicationInput, ProviderLedInput> = true;
