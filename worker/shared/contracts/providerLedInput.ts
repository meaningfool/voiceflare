/**
 * The provider-led conversation's input format, `provider-led-input/v1`, as an application such as
 * Lab builds and sends it: the model's instructions and its `finish` tool's description, the
 * conversation's duration, an optional farewell, the exact sentence the closing speaks, and an
 * optional cap on the closing, which Runtime reads as 45 s when it is absent. Runtime's
 * provider-led design checks it strictly when a Run starts
 * (`worker/runtime-core/designs/providerLed/design.ts`), and a compile contract keeps this type
 * equal to what that check accepts (`providerLed/applicationInput.typecheck.ts`).
 */
export type ProviderLedInput = Readonly<{
  contract: "provider-led-input/v1";
  /** The model's instructions, as plain text, not blank. */
  instructions: string;
  /** The description of `finish`, the one tool the model is offered, not blank. */
  finishToolDescription: string;
  /** The conversation's time limit, before the closing: a positive whole number. */
  durationMs: number;
  /** The sentence the closing speaks, word for word, not blank; absent, the closing speaks none. */
  farewell?: string;
  /** The closing's cap, a positive whole number; absent, the Runtime uses 45 s. */
  maximumClosingDurationMs?: number;
}>;
