/**
 * The host logs each turn decision a Design made as one `conversation.decision` record, from every
 * pass that made one, whether or not that pass wrote anything. The test
 * opens a real host in Node over an in-memory storage (`memoryState.testing.ts`) with OpenAI's call
 * a stand-in at its edge (`testDriver.ts`), and a catalog that starts a test design: provider-led's
 * contract and view, with a timer its opening sets to fire as the Run goes live, on which it
 * decides and proposes nothing, so that pass changes no stored state. The decision's values are
 * the test's own, not any design's.
 *
 * It also checks the static side of the capabilities: a Runtime offers a combination only on an
 * execution whose entry supports what the design declares, and each entry declares what its
 * execution does.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { realtimeTestDriver } from "../../providers/openaiRealtime/testing/testDriver.ts";
import { realtimeRecommendedSettings } from "../../providers/openaiRealtime/settings.ts";
import { providerSuccess } from "../../runtime/providerOutcomes.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { storingDelivery } from "../../runtime/testing/storingDelivery.ts";
import type { ProviderWebSocket } from "../../providers/openaiRealtime/openaiRealtimeDriver.ts";
import {
  applicationDeliveryTarget,
  type HostedStartRequest,
} from "../../shared/contracts/runtimeDelivery.ts";
import { loose, read } from "../../shared/testing/schemaReads.ts";
import { decisionSchema } from "../designs/api/decision.ts";
import { propose, type Decision, type Design } from "../designs/api/design.ts";
import { providerLedDesign, type ProviderLedInput } from "../designs/providerLed/design.ts";
import { cascadeExecution } from "../executions/cascade/performer.ts";
import { geminiLiveExecution } from "../executions/geminiLive/performer.ts";
import { realtimeExecution } from "../executions/realtime/performer.ts";
import { defaultRealtimeSettings } from "../run/realtime.testing.ts";
import { startRun } from "../run/start.ts";
import { declareRuntime, type HostedExecution } from "./declaration.ts";
import { RunDiagnosticLog } from "./diagnosticLog.ts";
import { hostedCascadeOn } from "./executions/cascade.ts";
import { hostedGeminiLiveOn } from "./executions/geminiLive.ts";
import { hostedRealtimeOn } from "./executions/realtime.ts";
import { hostLayer, openHost } from "./hostLayer.ts";
import { memoryHostState } from "./memoryState.testing.ts";
import { HostCatalog, HostDelivery } from "./services.ts";

const runId = "run-1";

const startBody: HostedStartRequest = {
  runId,
  profile: "realtime-v1",
  selection: {
    conversation: { id: "provider-led", version: 1 },
    execution: { id: "realtime", version: 1 },
  },
  connection: {
    exchangeId: `exchange-${runId}`,
    input: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
  },
  // Instructions no model receives: OpenAI's call is a stand-in.
  execution: { agentInput: createProviderLedInput("<agent instructions>", "<finish>") },
  startupExpiresAt: Date.now() + 30_000,
  deliveryTarget: applicationDeliveryTarget(runId),
  executionSettings: realtimeRecommendedSettings,
  language: "en",
};

/** The test design's one timer, which its opening sets to fire as the Run goes live. */
const Decide = Schema.TaggedUnion({ Decide: {} });

/** The decision the test design makes when its timer fires. */
const decision: Decision = {
  step: "<step>",
  turn: 2,
  source: "observation",
  observations: { stepComplete: { value: false, probability: 0.25 } },
  outcome: "stay",
};

/** Provider-led's contract and view, deciding on its timer and proposing nothing. */
const decidingDesign: Design<null, ProviderLedInput, typeof Decide.Type> = {
  name: "deciding",
  input: providerLedDesign.input,
  declarations: { ...providerLedDesign.declarations, timers: Decide },
  start: () => ({
    state: null,
    opening: [
      {
        kind: "set_timer",
        timer: { id: "decide", body: Decide.cases.Decide.make({}) },
        afterMs: 0,
      },
    ],
  }),
  on: (state, event) =>
    event.kind === "timer_fired"
      ? { state, proposal: propose(), decision }
      : { state, proposal: propose() },
  view: (state, input) => providerLedDesign.view(state, input),
};

/** OpenAI's side connection, which opens at once; `listening` settles once Runtime listens. */
function sideConnection() {
  let listened = () => {};
  const listening = new Promise<void>((resolve) => (listened = resolve));

  const socket: ProviderWebSocket = {
    readyState: 1,
    accept: () => undefined,
    close: () => undefined,
    send: () => undefined,
    addEventListener: (type) => {
      if (type === "error") listened();
    },
  };

  return { connect: async () => providerSuccess(socket), listening };
}

const Pass = loose({ event: Schema.NullOr(Schema.String), wrote: Schema.Boolean });

describe("conversation.decision", () => {
  it.effect(
    "logs the decision a Design made in a pass that wrote nothing, as the Design made it, once",
    () =>
      Effect.gen(function* () {
        const side = sideConnection();

        const driver = realtimeTestDriver({
          createCall: async () =>
            providerSuccess({
              status: 201,
              answerSdp: "answer-sdp",
              responseContentType: "application/sdp",
              sessionLocation: "https://provider.test/rtc_decision",
              sessionId: "rtc_decision",
              upstreamRequestId: "req_call",
            }),
          connectSideband: side.connect,
        });

        const state = memoryHostState();

        const host = yield* openHost(
          state,
          hostLayer(
            state,
            { OPENAI_API_KEY: Redacted.make("test-key") },
            declareRuntime({ "provider-led": [hostedRealtimeOn({ driver })] }),
            {
              delivery: Layer.succeed(HostDelivery, storingDelivery()),
              diagnosticLog: RunDiagnosticLog.readable,
              catalog: Layer.succeed(HostCatalog, {
                start: (execution, _contract, input, silenceLimitMs, now) =>
                  startRun({ design: decidingDesign, execution, input, silenceLimitMs, now }),
              }),
            },
          ),
        );

        yield* host.methods.startRun(startBody);
        yield* Effect.promise(() => side.listening);
        yield* host.methods.reportMediaReady(runId);
        yield* host.methods.stopRun(runId, {
          endReason: "participant_stopped",
          source: "browser_request",
        });

        const { records } = yield* host.methods.readDiagnostics(runId, null);
        const decided = records.filter(({ kind }) => kind === "conversation.decision");
        const passes = records.filter(({ kind }) => kind === "run.pass");
        const decidingPass = passes
          .map(({ payload }) => Pass.pipe(read)(JSON.parse(payload)))
          .find(({ event }) => event === "timer_fired:design");

        expect({
          decided: decided.map(({ version, payload }) => ({
            version,
            payload: decisionSchema.pipe(read)(JSON.parse(payload)),
          })),
          decidingPass: { event: decidingPass?.event, wrote: decidingPass?.wrote },
        }).toStrictEqual({
          decided: [{ version: 2, payload: decision }],
          decidingPass: { event: "timer_fired:design", wrote: false },
        });
      }),
  );
});

describe("the capabilities an execution's entry declares", () => {
  it("are those its execution declares", () => {
    expect([
      hostedRealtimeOn().selection.capabilities,
      hostedGeminiLiveOn().selection.capabilities,
      hostedCascadeOn().selection.capabilities,
    ]).toStrictEqual([
      realtimeExecution(defaultRealtimeSettings).capabilities,
      geminiLiveExecution({ interruption: "not_allowed" }).capabilities,
      cascadeExecution({ interruption: "not_allowed" }).capabilities,
    ]);
  });

  it("decide what a Runtime offers: no combination on an execution that lacks what its design declares", () => {
    const cascade = hostedCascadeOn();
    const gatedOnly: HostedExecution = {
      ...cascade,
      selection: { ...cascade.selection, capabilities: { replies: ["gated"], observe: true } },
    };

    expect(
      declareRuntime({ "provider-led": [hostedRealtimeOn(), gatedOnly] }).offers,
    ).toStrictEqual([{ contract: "provider-led-input/v1", execution: "realtime" }]);
  });
});
