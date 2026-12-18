import * as Redacted from "effect/Redacted";
import type { ProviderKeys } from "../shared/contracts/conversationSelection.ts";
import type { ExecutionCredentials } from "./nativeContracts.ts";

/**
 * The providers' keys Runtime reads, each `Redacted`, such as `OPENAI_API_KEY`: the keys its
 * declared executions name, once Runtime's Worker or Run controller read them from their bindings
 * (`worker/runtimeHost.ts`).
 */
export type RuntimeKeys = ProviderKeys;

/** Runtime's credentials of these names from its keys; an unset one is absent. */
export function readRuntimeCredentials(
  keys: RuntimeKeys,
  names: readonly string[],
): ExecutionCredentials {
  return Object.fromEntries(
    Object.entries(keys).filter(
      (entry): entry is [string, Redacted.Redacted<string>] =>
        names.includes(entry[0]) && Redacted.isRedacted(entry[1]),
    ),
  );
}
