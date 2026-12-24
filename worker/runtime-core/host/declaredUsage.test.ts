import { describe, expect, it } from "vitest";
import { cascadeUsageDeclarations } from "../../providers/cascade/usage.ts";
import { geminiLiveUsageDeclarations } from "../../providers/geminiLive/usage.ts";
import { realtimeUsageDeclarations } from "../../providers/openaiRealtime/usage.ts";
import type { DesignInput } from "../catalog.ts";
import type { Design } from "../designs/api/design.ts";
import { orderedSteps, withFarewell } from "../designs/api/inputSamples.testing.ts";
import { orderedStepsDesign } from "../designs/orderedSteps/design.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import { cascadeExecution } from "../executions/cascade/performer.ts";
import { silentPlayback } from "../executions/contract/playback.ts";
import type { Interruption } from "../executions/contract/interruption.ts";
import type { Execution, Performer } from "../executions/contract/performer.ts";
import type { UsageEvidence } from "../executions/contract/usage.ts";
import { geminiLiveExecution } from "../executions/geminiLive/performer.ts";
import { realtimeExecution } from "../executions/realtime/performer.ts";
import { cascadeLabel, fakeCascade, goLiveOnCascade } from "../run/cascade.testing.ts";
import { defaultRealtimeSettings } from "../run/realtime.testing.ts";
import { simulate } from "../run/simulation.testing.ts";
import { startRun } from "../run/start.ts";
import { withDeclaredUsage } from "./declaredUsage.ts";

const declared = {
  componentRole: "speech_to_speech",
  provider: "openai",
  model: "<model>",
  measure: "output_audio",
  unit: "token",
  quantity: 5,
} as const;

/** An execution whose Translate reports, for any raw message, the usage it was given. */
function reporting(usage: readonly UsageEvidence[]): Execution<null, never> {
  const performer: Performer<null, never> = {
    playback: silentPlayback,
    handle: null,
    translate: () => ({
      performer,
      events: [{ source: "driver", kind: "usage_reported", usage, output: null }],
    }),
    track: () => performer,
    carryOut: () => ({ performer, commands: [], clock: [], cut: [], delivered: [], warnings: [] }),
  };

  return {
    name: "reporting",
    capabilities: { replies: ["automatic"], observe: false },
    interruption: "not_allowed",
    resultWarnings: [],
    create: () => performer,
    fresh: () => performer,
  };
}

const declarations = [
  { componentRole: "speech_to_speech", provider: "openai", measure: "output_audio", unit: "token" },
] as const;

function reported(usage: readonly UsageEvidence[]) {
  return withDeclaredUsage(reporting(usage), declarations)
    .create("automatic")
    .translate({ kind: "raw", raw: null }).events;
}

describe("the host's usage declarations check", () => {
  it("usage whose entries the provider declares reaches the Record unchanged", () => {
    const usage: readonly UsageEvidence[] = [
      {
        status: "satisfied",
        componentRole: "speech_to_speech",
        key: "response:r",
        pendingKey: null,
        measurements: [declared],
      },
    ];

    expect(reported(usage)).toEqual([
      { source: "driver", kind: "usage_reported", usage, output: null },
    ]);
  });

  it("an entry the provider does not declare is dropped, and the Run's usage may be incomplete", () => {
    const undeclared = { ...declared, measure: "output_video" };
    expect(
      reported([
        {
          status: "satisfied",
          componentRole: "speech_to_speech",
          key: "response:r",
          pendingKey: null,
          measurements: [declared, undeclared],
        },
      ]),
    ).toEqual([
      {
        source: "driver",
        kind: "usage_reported",
        usage: [
          {
            status: "satisfied",
            componentRole: "speech_to_speech",
            key: "response:r",
            pendingKey: null,
            measurements: [declared],
          },
          { status: "uncertain" },
        ],
        output: null,
      },
    ]);
  });
});

describe("the checked execution keeps the execution's capabilities and reply mode", () => {
  const cascade = (interruption: Interruption = "not_allowed") =>
    withDeclaredUsage(cascadeExecution({ interruption }), cascadeUsageDeclarations);

  const realtime = withDeclaredUsage(
    realtimeExecution(defaultRealtimeSettings),
    realtimeUsageDeclarations,
  );

  const geminiLive = withDeclaredUsage(
    geminiLiveExecution({ interruption: "not_allowed" }),
    geminiLiveUsageDeclarations,
  );

  const startOn = <State, Input, Raw, Command>(
    design: Design<State, Input>,
    input: DesignInput,
    execution: Execution<Raw, Command>,
  ) => {
    const started = startRun({ design, execution, input, now: 0 });

    return started.kind === "refused" && started.cause === "capability"
      ? { refused: started.missing }
      : started.kind;
  };

  it("refuses ordered steps on Realtime and Gemini Live, which lack gated replies and observing, and starts provider-led on every execution and ordered steps on Cascade", () => {
    expect({
      orderedSteps: {
        realtime: startOn(orderedStepsDesign, orderedSteps, realtime),
        geminiLive: startOn(orderedStepsDesign, orderedSteps, geminiLive),
        cascade: startOn(orderedStepsDesign, orderedSteps, cascade()),
      },
      providerLed: {
        realtime: startOn(providerLedDesign, withFarewell, realtime),
        geminiLive: startOn(providerLedDesign, withFarewell, geminiLive),
        cascade: startOn(providerLedDesign, withFarewell, cascade()),
      },
    }).toStrictEqual({
      orderedSteps: {
        realtime: { refused: ["replies:gated", "observe"] },
        geminiLive: { refused: ["replies:gated", "observe"] },
        cascade: "started",
      },
      providerLed: { realtime: "started", geminiLive: "started", cascade: "started" },
    });
  });

  it("refuses before reading the input: a capability is missing whatever the input says", () => {
    expect(startOn(orderedStepsDesign, null, realtime)).toStrictEqual({
      refused: ["replies:gated", "observe"],
    });
  });

  it.each(["allowed", "not_allowed"] as const)(
    "%s: a Performer created gated through it starts no reply at a turn's end, and an automatic one does",
    (interruption) => {
      /** The commands a Run sends once its participant's first turn ended, on this design. */
      const afterFirstTurn = <State, Input>(design: Design<State, Input>, input: DesignInput) => {
        const sim = simulate({ design, execution: cascade(interruption), input, now: 0 });
        const fake = fakeCascade(sim);
        goLiveOnCascade(sim, fake);
        fake.reply("Hello there.");
        fake.answer();
        fake.speak("reply-1");
        fake.answer();
        sim.advance(1_000);
        fake.answer();
        const from = sim.commands().length;
        fake.speakUp("<answer>");
        fake.endTurn("<answer>");

        return sim.commands().slice(from).map(cascadeLabel);
      };

      expect({
        gated: afterFirstTurn(orderedStepsDesign, orderedSteps).filter((label) =>
          label.startsWith("respond"),
        ),
        automatic: afterFirstTurn(providerLedDesign, withFarewell).filter((label) =>
          label.startsWith("respond"),
        ),
      }).toStrictEqual({ gated: [], automatic: ["respond reply-2"] });
    },
  );
});
