/**
 * Runtime, as VoiceFlare's local stack runs it under `alchemy dev` (alchemy.run.ts): every
 * combination the catalog lists, with what a local build configures (`worker/runtime.local.ts`):
 * the build-gated stand-ins and the voice Gate's test option, which only a test's stage selects,
 * and the Run's log reader. It serves Lab, the one application this entry binds, with Runtime's
 * props on a local stage (`stack/runtime.ts`), and answers the local test tools' reads of a Run's
 * state and diagnostics over HTTP (`localRuntimeHttp`). Runtime's factory itself knows no
 * application (`worker/runtimeHost.ts`), and the standalone Runtime a deploy runs is
 * `worker/runtime.ts`, which holds none of this.
 */
import { runtimeProps } from "../stack/runtime.ts";
import { Lab } from "./labWorker.ts";
import { fullRuntime, localLayers } from "./runtime.local.ts";
import { runtimeEntry } from "./runtimeHost.ts";

export default runtimeEntry({
  declaration: fullRuntime,
  application: Lab,
  props: runtimeProps(import.meta.url),
  layers: localLayers,
  localReads: true,
});
