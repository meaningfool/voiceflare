// Registers stack/textModules.ts in this Node process. Passed to Node with `--import` wherever
// the stack's module graph is imported outside Vite.
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { isTextModule, textModuleSource } from "./textModules.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !isTextModule(new URL(url).pathname))
      return nextLoad(url, context);

    return { format: "module", source: textModuleSource(fileURLToPath(url)), shortCircuit: true };
  },
});
