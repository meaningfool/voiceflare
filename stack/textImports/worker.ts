// An Effect-native Worker, whose module Alchemy's plan imports in Node, that imports Lab's `.md`
// prompts through the module Lab imports them from, as Lab's Effect Worker brings them into the
// stack's Node import graph.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { promptLibrarySeed } from "../../src/apps/lab/content/promptLibrary.ts";

/** What the module holds wherever it is loaded: in Node for the plan, in the Worker's bundle. */
export const loaded = {
  prompts: Object.fromEntries(promptLibrarySeed.map((prompt) => [prompt.fileName, prompt.content])),
};

export default Cloudflare.Worker(
  "TextImports",
  {
    main: import.meta.url,
    workersDev: false,
    compatibility: { date: "2026-06-05", flags: ["nodejs_compat", "new_module_registry"] },
    // Lab's rule (stack/lab.ts).
    rules: [{ type: "Text", globs: ["**/*.md"] }],
  },
  Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.jsonUnsafe(loaded)) }),
);
