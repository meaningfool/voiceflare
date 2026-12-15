/**
 * What Cascade reports and needs, as its execution declares it: each part's credential, the usage
 * entries a Run can report, and its result warnings.
 *
 * - Speech-to-text reports the participant audio each recognition stream was sent.
 * - The language model reports each reply's input and output tokens, as Cerebras accounts them
 *   at the reply's end.
 * - Text-to-speech reports the text each output was given and the audio it made.
 *
 * Piece: providers/cascade
 * Implements: none
 */
import type {
  RuntimeUsageObservation,
  UsageDeclaration,
} from "../../shared/contracts/runtimeTerminalResult.ts";

/** Soniox's key, for speech-to-text and text-to-speech alike. */
export const sonioxCredential = "SONIOX_API_KEY";

/** Cerebras's key, for the language model. */
export const cerebrasCredential = "CEREBRAS_API_KEY";

/** The credentials a Cascade Run on Soniox and Cerebras needs, each once. */
export const cascadeCredentials = [sonioxCredential, cerebrasCredential] as const;

/** What each Cascade component reports of one operation, in its unit. */
const componentMeasures = Object.freeze({
  speech_to_text: [{ measure: "input_audio", unit: "audio_millisecond" }],
  language_model: [
    { measure: "input_text", unit: "token" },
    { measure: "output_text", unit: "token" },
  ],
  text_to_speech: [
    { measure: "input_text", unit: "character" },
    { measure: "output_audio", unit: "audio_millisecond" },
  ],
} as const);

export type CascadeComponent = keyof typeof componentMeasures;

type ComponentMeasure<Component extends CascadeComponent> =
  (typeof componentMeasures)[Component][number]["measure"];

/** The provider each component runs on. */
const componentProviders: Readonly<Record<CascadeComponent, string>> = Object.freeze({
  speech_to_text: "soniox",
  language_model: "cerebras",
  text_to_speech: "soniox",
});

/** What a Cascade Run may report: each component's measures on its provider. */
export const cascadeUsageDeclarations: readonly UsageDeclaration[] = Object.freeze(
  (["speech_to_text", "language_model", "text_to_speech"] as const).flatMap((component) =>
    componentMeasures[component].map(({ measure, unit }) => ({
      componentRole: component,
      provider: componentProviders[component],
      measure,
      unit,
    })),
  ),
);

/**
 * Cascade's result warnings: speech after Ending closed input may leave the final answer
 * incomplete.
 */
export const cascadeResultWarnings = Object.freeze(["final_input_may_be_incomplete"] as const);

/**
 * One operation's usage entries, naming its provider and model, leaving out each measure it did
 * not use; quantities are whole units.
 */
export function cascadeUsage<Component extends CascadeComponent>(
  component: Component,
  model: string,
  quantities: Readonly<Record<ComponentMeasure<Component>, number>>,
): readonly RuntimeUsageObservation[] {
  const counted: Readonly<Record<string, number>> = quantities;

  return componentMeasures[component].flatMap(({ measure, unit }) => {
    const quantity = Math.round(counted[measure] ?? 0);

    return quantity > 0
      ? [
          {
            componentRole: component,
            provider: componentProviders[component],
            model,
            measure,
            unit,
            quantity,
          },
        ]
      : [];
  });
}
