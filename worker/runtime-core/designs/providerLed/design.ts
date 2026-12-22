/**
 * Provider-led: the provider's model leads the conversation from the caller's instructions, with
 * one tool, `finish`. The model speaks first, and replies on its own whenever the participant's
 * turn ends (`replies: "automatic"`): it runs on every execution, and observes nothing. `finish` and the time limit both close the
 * conversation: the words in flight finish (#1227), then the closing speaks the input's
 * `farewell`, an exact sentence no model generates, or nothing when the input has none. The
 * closing allowance is the input's optional maximum closing duration, 45 s when it sets none.
 *
 * Its input contract, `provider-led-input/v1`, is strict: plain non-blank instructions and finish
 * tool description, a positive whole duration, an optional non-blank farewell and an optional
 * positive whole closing cap, and no other field. Applications read the same contract from
 * `worker/shared/contracts/providerLedInput.ts`.
 *
 * Piece: designs/providerLed
 * Implements: none
 */
import {
  defaultMaximumClosingDurationMs,
  noTimers,
  propose,
  requestClose,
  Schema,
  type Design,
  type Farewell,
} from "../api/design.ts";

const text = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const duration = Schema.Int.check(Schema.isGreaterThan(0));

const providerLedInput = Schema.Struct({
  contract: Schema.Literal("provider-led-input/v1"),
  instructions: text,
  finishToolDescription: text,
  durationMs: duration,
  farewell: Schema.optionalKey(text),
  maximumClosingDurationMs: Schema.optionalKey(duration),
});

export type ProviderLedInput = typeof providerLedInput.Type;

/** The one tool the model is offered: calling it closes the conversation. */
const finishTool = "finish";

/** The closing's farewell: the input's sentence, or none when the input has no farewell. */
function farewellOf(input: Readonly<{ farewell?: string }>): Farewell {
  return input.farewell === undefined
    ? { kind: "none" }
    : { kind: "sentence", text: input.farewell };
}

export const providerLedDesign: Design<null, ProviderLedInput> = {
  name: "provider-led",
  input: { version: "provider-led-input/v1", schema: providerLedInput },
  declarations: {
    timers: noTimers,
    timeLimitMs: (input) => input.durationMs,
    closingAllowanceMs: (input) =>
      input.maximumClosingDurationMs ?? defaultMaximumClosingDurationMs,
    replies: "automatic",
  },
  start: () => ({
    state: null,
    opening: [{ kind: "speak" }],
  }),
  on: (state, event, input) =>
    event.kind === "time_limit" || (event.kind === "tool_call" && event.name === finishTool)
      ? { state, proposal: requestClose(farewellOf(input)) }
      : { state, proposal: propose() },
  view: (_state, input) => ({
    stepLabel: "conversation",
    instructions: input.instructions,
    tools: [{ name: finishTool, description: input.finishToolDescription }],
  }),
};
