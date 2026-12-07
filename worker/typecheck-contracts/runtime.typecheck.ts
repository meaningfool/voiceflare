import type { RunControllerMethods } from "../runtime-core/host/operations.ts";
import type { RunControllerEntries } from "../runtimeController.ts";

// The Run controller's class names its methods alone (worker/runtimeController.ts), so the projects
// that read the class do not compile the host; these keep the names equal to the host's methods.
type SameNames<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const runControllerMethodNamesContract: SameNames<
  Exclude<keyof RunControllerEntries, "fetch" | "alarm">,
  keyof RunControllerMethods
> = true;

// @ts-expect-error Worker production scopes must not receive Vitest globals.
describe("Runtime Worker production scope", () => {});
