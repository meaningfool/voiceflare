/**
 * The voice Gate's test option (#1059) on the host: only a
 * local build selects it (`worker/runtimeLocalConfiguration.ts`), and only the full Runtime
 * (`worker/runtime.local.ts`) plugs it into its host (`gateLayer`). A deployed Runtime
 * (`worker/runtime.ts`) has none, and
 * no agent input or Start names it. A Run under it records `gate.test_options` once, as it
 * starts, and its execution's provider sees:
 *
 * - `noTools`: no tools and no tool choice; the instructions are unchanged.
 *
 * Each execution applies the option at its own provider's edge, as Realtime's part does
 * (`executions/realtimeGate.ts`): the Run and its execution see a provider that offers no tools,
 * as the provider would.
 *
 * Piece: host
 * Implements: none
 * I/O: none; each execution's edge applies the options.
 */
import { Layer } from "effect";
import {
  gateTestOptionsRecord,
  type GateTestOptions,
} from "../../shared/contracts/gateTestOptions.ts";
import { HostGate, type GateSession } from "./services.ts";

/** The host's Gate under these options, which every Run applies. */
export function gateLayer(options: GateTestOptions): Layer.Layer<HostGate> {
  const session: GateSession = { record: gateTestOptionsRecord(options), options };

  return Layer.succeed(HostGate, () => session);
}
