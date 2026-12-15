import type { GateTestOptions } from "../../worker/shared/contracts/gateTestOptions.ts";
import type { runtimeSecretNames } from "../../stack/environment.ts";

/**
 * The executions the suite runs its scenarios on, by id: each one's combination in Runtime's
 * catalog, which Lab's page selects, the provider keys its stack binds, and whether Lab's page
 * offers it an output cap, which a long passage lifts. Every shared scenario runs on each selected
 * execution, and an execution's own scenarios on it alone.
 */
export const executions = {
  realtime: {
    title: "Provider-led · Realtime",
    conversation: "provider-led-realtime",
    keys: ["OPENAI_API_KEY"],
    outputCap: true,
  },
  "gemini-live": {
    title: "Provider-led · Gemini Live",
    conversation: "provider-led-gemini-live",
    keys: ["GEMINI_API_KEY"],
    outputCap: false,
  },
  cascade: {
    title: "Provider-led · Cascade",
    conversation: "provider-led-cascade",
    keys: ["SONIOX_API_KEY", "CEREBRAS_API_KEY"],
    outputCap: false,
  },
} as const satisfies Readonly<
  Record<
    string,
    Readonly<{
      title: string;
      conversation: string;
      keys: readonly (typeof runtimeSecretNames)[number][];
      outputCap: boolean;
    }>
  >
>;

export type ExecutionId = keyof typeof executions;

export type Execution = (typeof executions)[ExecutionId];

/** Every execution's id, in the suite's order. */
const executionIds: readonly ExecutionId[] = ["realtime", "gemini-live", "cascade"];

/**
 * What `VOICE_EXECUTION`, or the Voice workflow's `execution` input, may name, and the executions
 * each name selects.
 */
const selections: ReadonlyMap<string, readonly ExecutionId[]> = new Map([
  ["realtime", ["realtime"]],
  ["gemini-live", ["gemini-live"]],
  ["cascade", ["cascade"]],
  ["all", executionIds],
]);

/** The selection of a run that names none. */
const defaultSelection = "realtime";

/**
 * The executions `selector` selects, in the suite's order: `VOICE_EXECUTION`'s value, the default
 * when unset or empty. Any other name fails, naming the ones there are.
 */
export function selectExecutions(selector: string | undefined): readonly ExecutionId[] {
  const name = selector === undefined || selector === "" ? defaultSelection : selector;
  const selected = selections.get(name);

  if (selected === undefined)
    throw new Error(
      `VOICE_EXECUTION names no execution: "${name}". Name one of ${[...selections.keys()].join(", ")}.`,
    );

  return selected;
}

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
 * The suite's scenarios, as its tests: each test's id, title and Runtime, the executions it runs
 * on when not all, and the issue of a known gap. Six are shared; Gemini Live and Cascade add the
 * check that a 1.5 s hesitation does not end the participant's turn. Farewell-free closings are left to the
 * property-based oracle (worker/runtime-core/run/histories.test.ts), and the page's microphone
 * switch-off to its unit and keyless tests.
 */
export const scenarios = [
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
    id: "leaked-speech-ignored",
    title: "4. Interruption not allowed ignores leaked speech",
    runtime: "gate",
  },
  {
    id: "hesitation-not-allowed",
    title: "5. A 1.5 s hesitation does not end the participant's turn, interruption not allowed",
    runtime: "gate",
    only: ["gemini-live", "cascade"],
  },
] as const satisfies readonly Readonly<{
  id: string;
  title: string;
  runtime: RuntimeName;
  /** The executions it runs on, when not every one. */
  only?: readonly ExecutionId[];
  /** The issue of a known gap: the test fails until it is fixed, so no default run includes it. */
  knownGap?: number;
}>[];

export type Scenario = (typeof scenarios)[number];

export type ScenarioId = Scenario["id"];

/** Whether `scenario` is a known gap, which runs only when asked for (`VOICE_KNOWN_GAPS=1`). */
export const isKnownGap = (scenario: Scenario) => "knownGap" in scenario;

/** Whether `scenario` runs on `execution`: every shared scenario does, an execution's own on it. */
const runsOn = (execution: ExecutionId, scenario: Scenario) =>
  !("only" in scenario) || (scenario.only as readonly ExecutionId[]).includes(execution);

/** The scenarios `execution` runs, in the suite's order. */
export const scenariosOf = (execution: ExecutionId) =>
  scenarios.filter((scenario) => runsOn(execution, scenario));

/**
 * A test's tags: its execution's, its scenario's Runtime's, which selects its Playwright project,
 * its scenario's own, and `@known-gap` for a known gap, which the default run leaves out.
 */
export const scenarioTags = (execution: ExecutionId, scenario: Scenario) => [
  `@${execution}`,
  `@${scenario.runtime}`,
  `@${scenario.id}`,
  ...(isKnownGap(scenario) ? ["@known-gap"] : []),
];

/** The execution and the scenario a test's tags name, if any. */
export function scenarioOfTags(
  tags: readonly string[],
): Readonly<{ execution: ExecutionId; scenario: Scenario }> | undefined {
  const execution = executionIds.find((id) => tags.includes(`@${id}`));
  const scenario = scenarios.find((candidate) => tags.includes(`@${candidate.id}`));

  return execution === undefined || scenario === undefined ? undefined : { execution, scenario };
}
