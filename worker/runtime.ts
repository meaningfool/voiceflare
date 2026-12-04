/**
 * Runtime, as the stack runs it (alchemy.run.ts): every combination the catalog lists, with what
 * a local build configures (`worker/runtime.local.ts`), in Runtime's Alchemy-native Worker and Run
 * controller (`worker/runtimeHost.ts`).
 */
import { fullRuntime, localLayers } from "./runtime.local.ts";
import { localRuntimeEntry } from "./runtimeHost.ts";

export default localRuntimeEntry(import.meta.url, fullRuntime, localLayers);
