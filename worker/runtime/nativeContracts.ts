import type { RuntimeLanguage, RuntimeReasoningEffort } from "../shared/contracts/runtimeStart.ts";

/**
 * What the provider connections share about a Run's settings and credentials, which the
 * host's executions prepare and read (`worker/runtime-core/host/`).
 */
type ReasoningEffort = RuntimeReasoningEffort;

/** JSON as an execution's settings hold it. */
export type ExecutionSettingsJson =
  | string
  | number
  | boolean
  | null
  | ExecutionSettingsArray
  | ExecutionSettingsObject;

interface ExecutionSettingsArray extends ReadonlyArray<ExecutionSettingsJson> {}

interface ExecutionSettingsObject {
  readonly [key: string]: ExecutionSettingsJson;
}

/** What the selected execution prepares its settings from: the Run's start choices. */
export type ExecutionSettingsPreparation = Readonly<{
  reasoningEffort: ReasoningEffort | null;
  /** The start request's execution settings, in the selected execution's format; opaque here. */
  requested?: ExecutionSettingsJson | undefined;
  /** The participant's language, which the speech providers use; English when none is given. */
  language?: RuntimeLanguage | undefined;
}>;

/**
 * The Runtime's credentials as one set, by name, such as `OPENAI_API_KEY`: each provider
 * declares the credentials it needs and takes its own from the set. A credential is present when
 * it is set and not empty.
 */
export type ExecutionCredentials = Readonly<Record<string, string>>;
