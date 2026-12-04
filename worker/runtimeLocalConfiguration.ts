import type { RealtimeDriverLayer } from "./providers/openaiRealtime/openaiRealtimeDriver.ts";
import { realtimeStandInDriver } from "./providers/openaiRealtime/testing/standInDriver.ts";
import type { GateTestOptions } from "./shared/contracts/gateTestOptions.ts";

/**
 * Build constants, not Worker settings: only a local stage's build defines them
 * (`alchemy.run.ts`, from `stack/environment.ts`), so no deployed variable, secret or
 * dashboard setting can select the Realtime stand-in or the Gate's test option. Only the stack's
 * harness tests select the stand-in (`stack/harness.setup.ts`); `pnpm dev` never does.
 */
declare const LOCAL_REALTIME_STAND_IN: boolean | undefined;
declare const LOCAL_GATE_NO_TOOLS: boolean | undefined;

const realtimeStandInSelected =
  typeof LOCAL_REALTIME_STAND_IN !== "undefined" && LOCAL_REALTIME_STAND_IN === true;

const noToolsSelected = typeof LOCAL_GATE_NO_TOOLS !== "undefined" && LOCAL_GATE_NO_TOOLS === true;

/** What a local build may configure: the Realtime stand-in and the voice Gate's test option. */
export type RuntimeLocalConfiguration = Readonly<{
  /** The stand-in at OpenAI's edge, which needs no key, when a local build selects it. */
  realtimeStandIn: RealtimeDriverLayer | undefined;
  gateTestOptions: GateTestOptions | undefined;
}>;

/**
 * This Runtime's configuration: OpenAI's Realtime API unless a local build selects the stand-in
 * at its edge, and the voice Gate's test option only when a local build selects it.
 */
export const localRuntimeConfiguration: RuntimeLocalConfiguration = Object.freeze({
  realtimeStandIn: realtimeStandInSelected ? realtimeStandInDriver : undefined,
  gateTestOptions: noToolsSelected ? Object.freeze({ noTools: true }) : undefined,
});
