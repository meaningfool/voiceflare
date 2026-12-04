import type { ExecutionCredentials } from "./nativeContracts.ts";

/**
 * The providers' keys Runtime reads, each as text: OpenAI's once Runtime's Worker or Run
 * controller read it from its Secrets Store binding (`worker/runtimeHost.ts`), and the others as
 * a local stage binds them (stack/runtime.ts).
 */
export type RuntimeKeys = Readonly<{
  OPENAI_API_KEY?: string | undefined;
  SONIOX_API_KEY?: string;
  GRADIUM_API_KEY?: string;
  CEREBRAS_API_KEY?: string;
}>;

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
