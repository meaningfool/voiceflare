import { Schema } from "effect";
import { serialized } from "../structs.ts";

/**
 * The provider-led conversation's input format, `provider-led-input/v1`, as an application such as
 * Lab builds and sends it: the model's instructions and its `finish` tool's description, the
 * conversation's duration, an optional farewell, the exact sentence the closing speaks, and an
 * optional cap on the closing, which Runtime reads as 45 s when it is absent. Runtime's
 * provider-led design checks the same contract (`worker/runtime-core/designs/providerLed/design.ts`).
 * Former formats (`original-interview-input/v1`, `goodbye-interview-input/v1`) are not accepted.
 */
const text = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, { expected: "a non-blank text" }),
);

const duration = Schema.Int.check(Schema.isGreaterThan(0));

export const providerLedInputContract = "provider-led-input/v1";

export const providerLedInputSchema = Schema.Struct({
  contract: Schema.Literal(providerLedInputContract),
  /** The model's instructions, as plain text. */
  instructions: text,
  /** The description of `finish`, the one tool the model is offered. */
  finishToolDescription: text,
  /** The conversation's time limit, before the closing. */
  durationMs: duration,
  /** The sentence the closing speaks, word for word; absent, the closing speaks no farewell. */
  farewell: Schema.optionalKey(text),
  /** The closing's cap; absent, the Runtime uses 45 s. */
  maximumClosingDurationMs: Schema.optionalKey(duration),
});

export type ProviderLedInput = typeof providerLedInputSchema.Type;

/** The input read from its JSON copy, refusing a field the format does not name. */
export const decodeProviderLedInput = Schema.decodeUnknownSync(serialized(providerLedInputSchema), {
  onExcessProperty: "error",
});
