import type { RuntimeLanguage, RuntimeReasoningEffort } from "../shared/contracts/runtimeStart.ts";

/**
 * What the provider connections share about a Run's settings and credentials, which the
 * interview host's executions prepare and read (`worker/interview/host/`). The rest of package
 * 7's native contracts went with its runtime (#1080).
 */
export type ReasoningEffort = RuntimeReasoningEffort;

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

/**
 * An execution's prepared session settings, in that execution's own format. The Runtime stores
 * them as they are and hands them back to the execution; it never reads them.
 */
export type PreparedExecutionSettings = ExecutionSettingsJson;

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

/** The declared credentials the set lacks, in their declared order. */
export function missingCredentials(
  declared: readonly string[],
  credentials: ExecutionCredentials,
): readonly string[] {
  return declared.filter((name) => !holdsCredential(name, credentials));
}

/** Whether the set holds a credential: it is set and not empty. */
export function holdsCredential(name: string, credentials: ExecutionCredentials): boolean {
  return (credentials[name] ?? "").length > 0;
}

/** A provider one part of an execution can run on, with the credential it needs. */
export type ExecutionPartProvider = Readonly<{ provider: string; credential: string }>;

/**
 * One part of an execution, such as Cascade's speech input, and the providers registered for it.
 * A Run names one of them; any one whose credential Runtime holds can serve the part.
 */
export type ExecutionPart = Readonly<{
  part: string;
  providers: readonly [ExecutionPartProvider, ...ExecutionPartProvider[]];
}>;

/**
 * The credentials of the parts no provider can serve, because the set holds none of their
 * credentials, in declared order and each named once: none when every part can be served.
 */
export function unservedPartCredentials(
  parts: readonly ExecutionPart[],
  credentials: ExecutionCredentials,
): readonly string[] {
  const unserved = parts.filter(
    ({ providers }) =>
      !providers.some(({ credential }) => holdsCredential(credential, credentials)),
  );

  return [
    ...new Set(unserved.flatMap(({ providers }) => providers.map(({ credential }) => credential))),
  ];
}
