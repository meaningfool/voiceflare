import { Option, Schema } from "effect";
import { OwnFields } from "../../shared/structs.ts";
import {
  defaultRuntimeLanguage,
  runtimeReasoningEffortValues,
} from "../../shared/contracts/runtimeStart.ts";
import type { ExecutionSettingsPreparation } from "../../runtime/nativeContracts.ts";
import {
  cascadeExecutionSettingsSchema,
  cascadeLanguageModelAccepts,
  cascadeProviderSettingsSchema,
  resolveCascadeProviderSettings,
} from "./settings.ts";

const cascadeSessionSettingsSchema = Schema.Struct({
  /** The pair's registered provider combination, `cascade-v1/<conversation id>`. */
  combination: Schema.NonEmptyString,
  /** The model's reasoning effort; none when none, or `none`, was requested. */
  reasoning: Schema.NullOr(
    Schema.Struct({ effort: Schema.Literals(runtimeReasoningEffortValues) }),
  ),
  toolChoice: Schema.Literal("auto"),
  maxOutputTokens: Schema.Literal("inf"),
  /** What each provider uses: the provider the start named, its settings and its defaults. */
  providers: cascadeProviderSettingsSchema,
});

/**
 * Cascade's prepared settings: only what its session uses. The model's requests send the tool
 * choice, the output cap and the reasoning effort; the combination names the pair's providers in
 * the settings summary; each provider uses its own settings.
 */
export type CascadeSessionSettings = typeof cascadeSessionSettingsSchema.Type;

/**
 * A start request's execution settings arrive as JSON, and are read from their JSON text:
 * inherited fields are not settings, and any field Cascade does not declare is refused.
 */
const decodeRequestedSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(cascadeExecutionSettingsSchema),
  { onExcessProperty: "error" },
);

/** The provider combination a Cascade pair of this Conversation registers. */
export function cascadeCombination(conversation: string): string {
  return `cascade-v1/${conversation}`;
}

/**
 * Prepares Cascade's settings from the Run's start choices: its reasoning effort, the start
 * request's execution settings, which name a provider for each component, and the participant's
 * language, which both speech providers take, English when none is given. A start without
 * execution settings, execution settings that are not Cascade's, and a reasoning effort the
 * chosen language model does not accept, such as `minimal` on Cerebras, are refused before any
 * provider work; the host refuses a language a chosen speech provider does not accept
 * (`unsupportedCascadeLanguage`). A requested reasoning effort of `none` sends no reasoning
 * effort, as no effort requested does.
 */
export function prepareCascadeSettings(
  combination: string,
  choices: ExecutionSettingsPreparation,
): CascadeSessionSettings {
  const requested =
    choices.requested === undefined
      ? Option.none()
      : decodeRequestedSettings(JSON.stringify(choices.requested));

  if (Option.isNone(requested)) throw new Error("invalid_execution_settings");
  const effort = choices.reasoningEffort;

  const providers = resolveCascadeProviderSettings(
    requested.value,
    choices.language ?? defaultRuntimeLanguage,
  );

  if (effort !== null && !cascadeLanguageModelAccepts(providers, effort))
    throw new Error("invalid_execution_settings");

  return {
    combination,
    reasoning: effort === null || effort === "none" ? null : { effort },
    toolChoice: "auto",
    maxOutputTokens: "inf",
    providers,
  };
}

const decodeStoredSettings = Schema.decodeUnknownSync(
  OwnFields.pipe(Schema.decodeTo(cascadeSessionSettingsSchema)),
  { onExcessProperty: "error" },
);

/**
 * Cascade's prepared settings as Runtime stored them: the kit's own persisted format, which its
 * session reads back when it starts. Settings it does not accept throw.
 */
export function decodeCascadeSessionSettings(value: unknown): CascadeSessionSettings {
  return decodeStoredSettings(value);
}

/**
 * The summary Runtime keeps of Cascade's settings, which the Run's diagnostics show. Lab reads a
 * summary's `model` and `maxOutputTokens` as its run's model and token cap; for Cascade the model
 * is the combination. Each provider's settings follow, as the Run used them: a null Soniox
 * setting was not sent, so Soniox's default applied.
 */
export function summarizeCascadeSettings(settings: CascadeSessionSettings) {
  const summary = {
    model: settings.combination,
    maxOutputTokens: settings.maxOutputTokens,
    ...structuredClone(settings.providers),
  };

  return settings.reasoning === null
    ? summary
    : { ...summary, reasoningEffort: settings.reasoning.effort };
}
