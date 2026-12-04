import type { RealtimeDriverLayer } from "./providers/openaiRealtime/openaiRealtimeDriver.ts";
import { realtimeStandInDriver } from "./providers/openaiRealtime/testing/standInDriver.ts";
import type { GateTestOptions } from "./shared/contracts/gateTestOptions.ts";

/**
 * Build constants, not Worker settings: only a local stage's build defines them
 * (`alchemy.run.ts`, from `stack/environment.ts`), so no deployed variable, secret or
 * dashboard setting can select the Realtime stand-in or a Gate test option. Only the stack's
 * harness tests select the stand-in (`stack/harness.setup.ts`); `pnpm dev` never does.
 */
declare const LOCAL_REALTIME_STAND_IN: boolean | undefined;
declare const LOCAL_GATE_NO_TOOLS: boolean | undefined;
declare const LOCAL_GATE_SUPPLIED_NEXT_QUESTION: boolean | undefined;

const realtimeStandInSelected =
  typeof LOCAL_REALTIME_STAND_IN !== "undefined" && LOCAL_REALTIME_STAND_IN === true;

const noToolsSelected = typeof LOCAL_GATE_NO_TOOLS !== "undefined" && LOCAL_GATE_NO_TOOLS === true;

const suppliedNextQuestionSelected =
  typeof LOCAL_GATE_SUPPLIED_NEXT_QUESTION !== "undefined" &&
  LOCAL_GATE_SUPPLIED_NEXT_QUESTION === true;

/** What a local build may configure: the Realtime stand-in and the voice Gate's test options. */
export type RuntimeLocalConfiguration = Readonly<{
  /** The stand-in at OpenAI's edge, which needs no key, when a local build selects it. */
  realtimeStandIn: RealtimeDriverLayer | undefined;
  gateTestOptions: GateTestOptions | undefined;
}>;

/**
 * This Runtime's configuration: OpenAI's Realtime API unless a local build selects the stand-in
 * at its edge, and the voice Gate's test options only when a local build selects them.
 */
export const localRuntimeConfiguration: RuntimeLocalConfiguration = Object.freeze({
  realtimeStandIn: realtimeStandInSelected ? realtimeStandInDriver : undefined,
  gateTestOptions:
    noToolsSelected || suppliedNextQuestionSelected
      ? Object.freeze({
          noTools: noToolsSelected,
          suppliedNextQuestion: suppliedNextQuestionSelected,
        })
      : undefined,
});
