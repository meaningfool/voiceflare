// Runtime's RPC methods for Lab (#1328; worker/shared/contracts/runtime.ts). Each operation on a
// Run calls the Run's controller over its typed RPC stub (`worker/runtimeRunMethods.ts`), and the
// catalog and the check of a selection's input answer from Runtime's declaration
// (`worker/runtimeWorker.ts`). A Start through these methods delivers to Lab.
import { runMethods, startFor } from "./runtimeRunMethods.ts";
import type { RunControllers, RuntimeOperations } from "./runtimeWorker.ts";
import type { LabRuntimeMethods } from "./shared/contracts/runtime.ts";

/** Lab's methods, over the Runs' controllers and Runtime's own operations. */
export function labRuntimeMethods(
  controllers: RunControllers,
  operations: RuntimeOperations,
): LabRuntimeMethods {
  return {
    ...runMethods(controllers, operations),
    listConversationSelections: operations.listConversationSelections,
    checkConversationInput: operations.checkConversationInput,
    startLabRun: startFor(controllers, "lab"),
  };
}
