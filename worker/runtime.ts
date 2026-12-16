/**
 * Runtime, as VoiceFlare's local stack runs it (alchemy.run.ts): every combination the catalog
 * lists, with what a local build configures (`worker/runtime.local.ts`), serving Lab, the one
 * application this entry binds, with Runtime's props on a local stage (`stack/runtime.ts`), and
 * answering the local test tools' reads of a Run over HTTP. Runtime's factory itself knows no
 * application (`worker/runtimeHost.ts`).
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
