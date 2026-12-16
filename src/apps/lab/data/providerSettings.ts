import { Option, Schema } from "effect";
import type { ProviderDeclaration } from "../../../../worker/shared/contracts/conversationSelection.ts";

/**
 * What Lab's execution panels read of a provider's settings in Runtime's catalog: for each
 * setting, the values its JSON Schema allows, as choices, text or numbers, or the bounds of its
 * number, and the settings the provider recommends to start from. Each panel names its settings, labels and steps
 * itself (`executionPanels.tsx`); the catalog decides what each may be.
 */

/** The JSON Schema keywords a setting's choices and bounds come from. */
const settingKeywords = {
  enum: Schema.optionalKey(Schema.Array(Schema.Json)),
  minimum: Schema.optionalKey(Schema.Finite),
  maximum: Schema.optionalKey(Schema.Finite),
};

/** One setting's JSON Schema: its choices or bounds, or those of the alternatives it allows. */
const SettingSchema = Schema.Struct({
  ...settingKeywords,
  anyOf: Schema.optionalKey(Schema.Array(Schema.Struct(settingKeywords))),
});

const SettingsSchema = Schema.Struct({
  properties: Schema.Record(Schema.String, SettingSchema),
});

const decodeSettingsSchema = Schema.decodeUnknownOption(SettingsSchema);

/** A number setting's bounds, as its JSON Schema states them. */
export type LabSettingBounds = Readonly<{ minimum: number; maximum: number }>;

/** A provider's settings as Lab's panels read them. */
export type LabProviderSettings = Readonly<{
  /** The values a setting allows that are text, such as a voice's names; none for no setting. */
  choices(setting: string): readonly string[];
  /** The values a setting allows that are numbers, such as Gradium's delays; none for no setting. */
  numberChoices(setting: string): readonly number[];
  /** The bounds of a setting's number, or of its alternative that is a number; null without. */
  bounds(setting: string): LabSettingBounds | null;
  /** The settings the provider recommends, as Runtime's catalog gives them. */
  recommended: ProviderDeclaration["recommended"];
}>;

/** A provider's settings, or null when its JSON Schema does not describe them by property. */
export function readProviderSettings(provider: ProviderDeclaration): LabProviderSettings | null {
  return Option.match(decodeSettingsSchema(provider.settingsSchema), {
    onNone: () => null,
    onSome: ({ properties }) => {
      const alternatives = (setting: string) => {
        const schema = properties[setting];

        return schema === undefined ? [] : [schema, ...(schema.anyOf ?? [])];
      };

      return {
        choices: (setting) =>
          alternatives(setting).flatMap((schema) =>
            (schema.enum ?? []).filter((value) => typeof value === "string"),
          ),
        numberChoices: (setting) =>
          alternatives(setting).flatMap((schema) =>
            (schema.enum ?? []).filter((value) => typeof value === "number"),
          ),
        bounds: (setting) => {
          const bounded = alternatives(setting).find(
            (schema) => schema.minimum !== undefined && schema.maximum !== undefined,
          );

          return bounded?.minimum === undefined || bounded.maximum === undefined
            ? null
            : { minimum: bounded.minimum, maximum: bounded.maximum };
        },
        recommended: provider.recommended,
      };
    },
  });
}
