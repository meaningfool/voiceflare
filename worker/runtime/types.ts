import type { ExecutionCredentials } from "./nativeContracts.ts";

/**
 * The providers' keys Runtime reads, each as text: OpenAI's, the only one, once Runtime's Worker or
 * Run controller read it from its Secrets Store binding (`worker/runtimeHost.ts`).
 */
export type RuntimeKeys = Readonly<{ OPENAI_API_KEY?: string | undefined }>;

/** Runtime's credentials of these names from its keys; an unset one is absent. */
export function readRuntimeCredentials(
  keys: RuntimeKeys,
  names: readonly string[],
): ExecutionCredentials {
  return Object.fromEntries(
    Object.entries(keys).filter(
      (entry): entry is [string, string] =>
        names.includes(entry[0]) && typeof entry[1] === "string",
    ),
  );
}
