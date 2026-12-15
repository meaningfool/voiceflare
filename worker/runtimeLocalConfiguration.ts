import type { CascadeConnectorLayer } from "./providers/cascade/connection.ts";
import { cascadeStandIn } from "./providers/cascade/testing/standIn.ts";
import type { GeminiLiveConnectorLayer } from "./providers/geminiLive/connection.ts";
import { geminiLiveStandIn } from "./providers/geminiLive/testing/standIn.ts";
import type { RealtimeDriverLayer } from "./providers/openaiRealtime/openaiRealtimeDriver.ts";
import { realtimeStandInDriver } from "./providers/openaiRealtime/testing/standInDriver.ts";
import type { GateTestOptions } from "./shared/contracts/gateTestOptions.ts";

/**
 * Build constants, not Worker settings: only a local stage's build defines them
 * (`alchemy.run.ts`, from `stack/environment.ts`), so no deployed variable, secret or
 * dashboard setting can select a stand-in or the Gate's test option. Only the stack's harness
 * tests select the Realtime stand-in and the Cascade one (`stack/harness.setup.ts`), and only they
 * and the Lab smoke test the Gemini Live one; `pnpm dev` never does.
 */
declare const LOCAL_REALTIME_STAND_IN: boolean | undefined;
declare const LOCAL_GEMINI_LIVE_STAND_IN: boolean | undefined;
declare const LOCAL_CASCADE_STAND_IN: boolean | undefined;
declare const LOCAL_GATE_NO_TOOLS: boolean | undefined;

const realtimeStandInSelected =
  typeof LOCAL_REALTIME_STAND_IN !== "undefined" && LOCAL_REALTIME_STAND_IN === true;

const geminiLiveStandInSelected =
  typeof LOCAL_GEMINI_LIVE_STAND_IN !== "undefined" && LOCAL_GEMINI_LIVE_STAND_IN === true;

const cascadeStandInSelected =
  typeof LOCAL_CASCADE_STAND_IN !== "undefined" && LOCAL_CASCADE_STAND_IN === true;

const noToolsSelected = typeof LOCAL_GATE_NO_TOOLS !== "undefined" && LOCAL_GATE_NO_TOOLS === true;

/** What a local build may configure: the stand-ins and the voice Gate's test option. */
export type RuntimeLocalConfiguration = Readonly<{
  /** The stand-in at OpenAI's edge, which needs no key, when a local build selects it. */
  realtimeStandIn: RealtimeDriverLayer | undefined;
  /** The stand-in at Google's edge, which needs no key, when a local build selects it. */
  geminiLiveStandIn: GeminiLiveConnectorLayer | undefined;
  /** The stand-in at Soniox's and Cerebras's edge, which needs no key, when a local build selects it. */
  cascadeStandIn: CascadeConnectorLayer | undefined;
  gateTestOptions: GateTestOptions | undefined;
}>;

/**
 * This Runtime's configuration: OpenAI's Realtime API, Google's Gemini Live API, and Soniox and
 * Cerebras for Cascade, unless a local build selects the stand-in at their edge, and the voice
 * Gate's test option only when a local build selects it.
 */
export const localRuntimeConfiguration: RuntimeLocalConfiguration = Object.freeze({
  realtimeStandIn: realtimeStandInSelected ? realtimeStandInDriver : undefined,
  geminiLiveStandIn: geminiLiveStandInSelected ? geminiLiveStandIn : undefined,
  cascadeStandIn: cascadeStandInSelected ? cascadeStandIn : undefined,
  gateTestOptions: noToolsSelected ? Object.freeze({ noTools: true }) : undefined,
});
