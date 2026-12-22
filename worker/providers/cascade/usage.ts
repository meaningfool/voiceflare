/**
 * What Cascade reports and needs, as its execution declares it: each provider's credential, the
 * usage entries a Run can report on each part's providers, and its result warnings.
 *
 * - Speech-to-text reports the participant audio each recognition stream was sent, on Soniox or
 *   Gradium.
 * - The language model reports each reply's input and output tokens, as Cerebras or OpenAI
 *   accounts them at the reply's end.
 * - The decision model, which only a conversation that observes has, reports each observation's
 *   input and output tokens, as Cerebras, OpenAI or TypeSafe accounts them in its answer.
 * - Text-to-speech reports the text each output was given and the audio it made, on Soniox or
 *   Gradium.
 *
 * Piece: providers/cascade
 * Implements: none
 */
import type {
  RuntimeUsageObservation,
  UsageDeclaration,
} from "../../shared/contracts/runtimeTerminalResult.ts";

/**
 * Each provider's key: Soniox's and Gradium's for speech-to-text and text-to-speech alike,
 * Cerebras's and OpenAI's for the language model and the decision model, and TypeSafe's for the
 * decision model alone.
 */
const providerCredentials = Object.freeze({
  soniox: "SONIOX_API_KEY",
  gradium: "GRADIUM_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  openai: "OPENAI_API_KEY",
  typesafe: "TYPESAFE_API_KEY",
} as const);

export type CascadeProvider = keyof typeof providerCredentials;

/** A provider's key. */
export function credentialOf<Provider extends CascadeProvider>(
  provider: Provider,
): (typeof providerCredentials)[Provider] {
  return providerCredentials[provider];
}

/** What each Cascade component reports of one operation, in its unit. */
const componentMeasures = Object.freeze({
  speech_to_text: [{ measure: "input_audio", unit: "audio_millisecond" }],
  language_model: [
    { measure: "input_text", unit: "token" },
    { measure: "output_text", unit: "token" },
  ],
  decision_model: [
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

/** The providers each component may run on, in the catalog's order. */
const componentProviders: Readonly<Record<CascadeComponent, readonly CascadeProvider[]>> =
  Object.freeze({
    speech_to_text: ["soniox", "gradium"],
    language_model: ["cerebras", "openai"],
    decision_model: ["cerebras", "openai", "typesafe"],
    text_to_speech: ["soniox", "gradium"],
  });

/** What a Run may report on these components: each one's measures on each of its providers. */
const declarationsOf = (components: readonly CascadeComponent[]): readonly UsageDeclaration[] =>
  Object.freeze(
    components.flatMap((component) =>
      componentProviders[component].flatMap((provider) =>
        componentMeasures[component].map(({ measure, unit }) => ({
          componentRole: component,
          provider,
          measure,
          unit,
        })),
      ),
    ),
  );

/** What a Cascade Run whose conversation does not observe may report: its three parts' usage. */
export const cascadeUsageDeclarations = declarationsOf([
  "speech_to_text",
  "language_model",
  "text_to_speech",
]);

/**
 * What a Cascade Run whose conversation observes may report: its four parts' usage, the decision
 * model's after the language model's, as the parts are ordered.
 */
export const cascadeObservingUsageDeclarations = declarationsOf([
  "speech_to_text",
  "language_model",
  "decision_model",
  "text_to_speech",
]);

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
  provider: CascadeProvider,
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
            provider,
            model,
            measure,
            unit,
            quantity,
          },
        ]
      : [];
  });
}
