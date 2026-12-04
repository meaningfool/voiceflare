import { describe, expect, it } from "vitest";
import { silentPlayback } from "../executions/contract/playback.ts";
import type { Execution, Performer } from "../executions/contract/performer.ts";
import type { UsageEvidence } from "../executions/contract/usage.ts";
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
    carryOut: () => ({ performer, commands: [], clock: [], cut: [], warnings: [] }),
  };

  return {
    name: "reporting",
    interruption: "not_allowed",
    capabilities: [],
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
    .create()
    .translate({ kind: "raw", raw: null }).events;
}

describe("D29 · the host's usage declarations check", () => {
  it("D29 · usage whose entries the provider declares reaches the Record unchanged", () => {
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

  it("D29 · an entry the provider does not declare is dropped, and the Run's usage may be incomplete", () => {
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
