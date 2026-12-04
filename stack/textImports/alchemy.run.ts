import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import TextImports from "./worker.ts";

export default Alchemy.Stack(
  "VoiceFlareTextImports",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
    secrets: [Alchemy.Secrets.ProcessEnv()],
  },
  Effect.gen(function* () {
    const worker = yield* TextImports;

    return { url: worker.url };
  }),
);
