/**
 * Cascade's usage (D29), as package 7's Cascade kit reports it (`worker/providers/cascade/
 * usage.ts`, which this folder may not import): each output expects its model response, when it
 * asks the model, and its synthesis once it started, and settles both once the output driver is
 * done with it: the model's account of its tokens, or unknown usage when the model gave none,
 * and the characters synthesis was given and the audio delivered. Each listening opportunity
 * expects its speech input when it opens and settles it with the audio it forwarded. Keys and
 * entries are package 7's: `<component>:<output or opportunity>`, measures it did not use left
 * out.
 *
 * Piece: executions/cascade
 * Implements: D29
 * Plan: ../../../../docs/plans/runtime-target-design.md#decisions
 */
import type { RuntimeUsageObservation, UsageEvidence } from "../contract/usage.ts";

/** What each Cascade component reports of one provider's work, in its unit. */
const componentMeasures = {
  speech_to_text: [{ measure: "input_audio", unit: "audio_millisecond" }],
  language_model: [
    { measure: "input_text", unit: "token" },
    { measure: "output_text", unit: "token" },
  ],
  text_to_speech: [
    { measure: "input_text", unit: "character" },
    { measure: "output_audio", unit: "audio_millisecond" },
  ],
} as const;

type Component = keyof typeof componentMeasures;

type Measure<C extends Component> = (typeof componentMeasures)[C][number]["measure"];

/** The account a provider gave of one operation: who served it, and its quantities. */
export type Account<C extends Component> = Readonly<{
  provider: string;
  model: string;
  quantities: Readonly<Record<Measure<C>, number>>;
}>;

export function expectedUsage(component: Component, key: string): UsageEvidence {
  return { status: "expected", componentRole: component, key: `${component}:${key}` };
}

/** One operation's settled usage: its entries, or unknown usage when there is no account. */
export function settledUsage<C extends Component>(
  component: C,
  key: string,
  account: Account<C> | null,
): UsageEvidence {
  const identity = { componentRole: component, key: `${component}:${key}`, pendingKey: null };

  if (account === null) return { ...identity, status: "unavailable" };
  const quantities: Readonly<Record<string, number | undefined>> = account.quantities;

  const measurements = componentMeasures[component].flatMap(
    ({ measure, unit }): RuntimeUsageObservation[] => {
      const quantity = quantities[measure] ?? 0;

      return quantity > 0
        ? [
            {
              componentRole: component,
              provider: account.provider,
              model: account.model,
              measure,
              unit,
              quantity,
            },
          ]
        : [];
    },
  );

  return { ...identity, status: "satisfied", measurements };
}
