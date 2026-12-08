import type { GateTestOptions } from "../../worker/shared/contracts/gateTestOptions.ts";

/**
 * The Runtimes the suite runs on, one stack after the other. `tools` is an ordinary Runtime: a
 * normal finish needs the model's `finish`. `gate` has the voice Gate's no-tools option,
 * a local build constant (worker/shared/contracts/gateTestOptions.ts), so no model decision can
 * end a Run that the participant, the time limit or an interruption is meant to shape.
 */
export const runtimes: Readonly<Record<"tools" | "gate", Readonly<{ gate?: GateTestOptions }>>> = {
  tools: {},
  gate: { gate: { noTools: true } },
};

export type RuntimeName = keyof typeof runtimes;

/** The Runtimes in the order the runner starts them. */
export const runtimeNames: readonly RuntimeName[] = ["tools", "gate"];

/**
 * The four scenarios of #5, the second with #65's Stop while the agent speaks, as the suite's
 * tests: each test's id, title and Runtime, and the issue of a known gap.
 */
export const scenarios = [
  {
    id: "finish-without-farewell",
    title: "1. Normal finish without a farewell",
    runtime: "tools",
  },
  {
    id: "finish-with-farewell",
    title: "1. Normal finish with a farewell",
    runtime: "tools",
  },
  { id: "stop-mid-speech", title: "2. Participant Stop mid-speech", runtime: "gate" },
  {
    id: "stop-while-agent-speaks",
    title: "2. Participant Stop while the agent speaks",
    runtime: "gate",
  },
  {
    id: "time-limit-without-farewell",
    title: "3. Time limit without a farewell",
    runtime: "gate",
  },
  {
    id: "time-limit-with-farewell",
    title: "3. Time limit with a farewell",
    runtime: "gate",
  },
  {
    id: "interruption-allowed",
    title: "4. Interruption allowed cuts the agent",
    runtime: "gate",
  },
  {
    id: "interruption-not-allowed",
    title: "4. Interruption not allowed keeps the microphone off while the agent speaks",
    runtime: "gate",
  },
  {
    id: "leaked-speech-ignored",
    title: "4. Interruption not allowed ignores leaked speech",
    runtime: "gate",
  },
] as const satisfies readonly Readonly<{
  id: string;
  title: string;
  runtime: RuntimeName;
  /** The issue of a known gap: the test fails until it is fixed, so no default run includes it. */
  knownGap?: number;
}>[];

export type Scenario = (typeof scenarios)[number];

export type ScenarioId = Scenario["id"];

/** Whether `scenario` is a known gap, which runs only when asked for (`VOICE_KNOWN_GAPS=1`). */
export const isKnownGap = (scenario: Scenario) => "knownGap" in scenario;

/**
 * A scenario's tags: its Runtime's, which selects its Playwright project, its own, and
 * `@known-gap` for a known gap, which the default run leaves out.
 */
export const scenarioTags = (scenario: Scenario) => [
  `@${scenario.runtime}`,
  `@${scenario.id}`,
  ...(isKnownGap(scenario) ? ["@known-gap"] : []),
];

/** The scenario a test's tags name, if any. */
export const scenarioOfTags = (tags: readonly string[]): Scenario | undefined =>
  scenarios.find((scenario) => tags.includes(`@${scenario.id}`));
