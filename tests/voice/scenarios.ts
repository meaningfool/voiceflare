import type { GateTestOptions } from "../../worker/shared/contracts/gateTestOptions.ts";
import type { runtimeSecretNames } from "../../stack/environment.ts";

/**
 * The executions the suite runs its scenarios on, by id: each one's combination in Runtime's
 * catalog, which Lab's page selects, the provider keys its stack binds, Cascade's those of its
 * providers (`cascadeKeys`), and whether Lab's page offers it an output cap, which a long passage
 * lifts. Every scenario runs on each selected execution.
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
    keys: "cascade",
    outputCap: false,
  },
} as const satisfies Readonly<
  Record<
    string,
    Readonly<{
      title: string;
      conversation: string;
      keys: readonly RuntimeSecretName[] | "cascade";
      outputCap: boolean;
    }>
  >
>;

type RuntimeSecretName = (typeof runtimeSecretNames)[number];

/**
 * Ordered steps on Cascade, which only Cascade offers: its catalog entry, which no Lab form edits
 * yet, so that its scenarios start it through Lab's direct runner, from a raw JSON Start.
 */
export const orderedStepsCascade = {
  id: "ordered-steps-cascade",
  selection: {
    conversation: { id: "ordered-steps", version: 1 },
    execution: { id: "cascade", version: 1 },
  },
} as const;

/**
 * Cascade's providers in the suite, each part's with the key it needs: Soniox, Cerebras and
 * Soniox by default, with Cerebras's decision model for ordered steps, so that paid runs do not
 * multiply across combinations, or, for a manual spot-check, the one `CASCADE_STT`,
 * `CASCADE_LLM`, `CASCADE_DECISION_MODEL` or `CASCADE_TTS` names, the decision model on
 * Cerebras, OpenAI or TypeSafe's Jev. Every Cascade run includes ordered steps' scenarios, so its
 * decision model's key is always among its keys, TypeSafe's only when it decides.
 */
const cascadeParts = {
  speechInput: {
    variable: "CASCADE_STT",
    providers: { soniox: "SONIOX_API_KEY", gradium: "GRADIUM_API_KEY" },
    fallback: "soniox",
  },
  languageModel: {
    variable: "CASCADE_LLM",
    providers: { cerebras: "CEREBRAS_API_KEY", openai: "OPENAI_API_KEY" },
    fallback: "cerebras",
  },
  decisionModel: {
    variable: "CASCADE_DECISION_MODEL",
    providers: {
      cerebras: "CEREBRAS_API_KEY",
      openai: "OPENAI_API_KEY",
      typesafe: "TYPESAFE_API_KEY",
    },
    fallback: "cerebras",
  },
  speechOutput: {
    variable: "CASCADE_TTS",
    providers: { soniox: "SONIOX_API_KEY", gradium: "GRADIUM_API_KEY" },
    fallback: "soniox",
  },
} as const satisfies Readonly<
  Record<
    string,
    Readonly<{
      variable: string;
      providers: Readonly<Record<string, RuntimeSecretName>>;
      fallback: string;
    }>
  >
>;

type CascadePart = keyof typeof cascadeParts;

/** The provider each of Cascade's parts runs on in the suite, by part. */
export type CascadeProviders = Readonly<Record<CascadePart, string>>;

/** Cascade's parts, in the order ordered steps' catalog entry names them. */
const cascadePartNames: readonly CascadePart[] = [
  "speechInput",
  "languageModel",
  "decisionModel",
  "speechOutput",
];

/**
 * Cascade's providers in a run: each part's default, or the one its variable names in
 * `environment`, unset or empty leaving the default. Any other name fails before anything starts,
 * naming the ones there are.
 */
export function selectCascadeProviders(
  environment: Readonly<Partial<Record<string, string>>>,
): CascadeProviders {
  const providerOf = (part: CascadePart) => {
    const { variable, providers, fallback } = cascadeParts[part];
    const named = environment[variable];

    if (named === undefined || named === "") return fallback;

    if (!Object.hasOwn(providers, named))
      throw new Error(
        `${variable} names no provider: "${named}". Name one of ${Object.keys(providers).join(", ")}.`,
      );

    return named;
  };

  return {
    speechInput: providerOf("speechInput"),
    languageModel: providerOf("languageModel"),
    decisionModel: providerOf("decisionModel"),
    speechOutput: providerOf("speechOutput"),
  };
}

/** The variable that sets TypeSafe's threshold, when its Jev decides. */
const thresholdVariable = "CASCADE_DECISION_THRESHOLD";

/**
 * The threshold TypeSafe's Jev decides at in a run: the one `CASCADE_DECISION_THRESHOLD` names, a
 * number from 0 to 1, or null when it is unset or empty, for the 0.5 the catalog recommends. It
 * sets Jev's threshold alone: naming one for another decision model, or naming anything but such a
 * number, fails before anything starts.
 */
export function selectDecisionThreshold(
  environment: Readonly<Partial<Record<string, string>>>,
  chosen: CascadeProviders,
): number | null {
  const named = environment[thresholdVariable];

  if (named === undefined || named === "") return null;

  if (chosen.decisionModel !== "typesafe")
    throw new Error(
      `${thresholdVariable} sets TypeSafe's threshold, but the decision model is ${chosen.decisionModel}. Set CASCADE_DECISION_MODEL=typesafe, or unset ${thresholdVariable}.`,
    );
  const threshold = Number(named);

  if (named.trim() === "" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new Error(
      `${thresholdVariable} names no threshold: "${named}". Name a number from 0 to 1.`,
    );

  return threshold;
}

/** The keys Cascade's providers need, each once, in its parts' order, its decision model's included. */
export function cascadeKeys(chosen: CascadeProviders): readonly RuntimeSecretName[] {
  return [
    ...new Set(
      cascadePartNames.flatMap((part) => {
        const providers: Readonly<Record<string, RuntimeSecretName>> = cascadeParts[part].providers;
        const key = providers[chosen[part]];

        return key === undefined ? [] : [key];
      }),
    ),
  ];
}

/** The provider keys an execution's stack binds; Cascade's are those of the providers chosen. */
export function executionKeys(
  execution: ExecutionId,
  cascade: CascadeProviders,
): readonly RuntimeSecretName[] {
  const { keys } = executions[execution];

  return keys === "cascade" ? cascadeKeys(cascade) : keys;
}

/**
 * How a run names Cascade's providers, as its report does: the speech-to-text's, the model's and
 * the text-to-speech's, then the decision model's: `soniox/cerebras/soniox, decision model
 * cerebras`.
 */
export const cascadeProvidersName = (chosen: CascadeProviders) =>
  `${chosen.speechInput}/${chosen.languageModel}/${chosen.speechOutput}, decision model ${chosen.decisionModel}`;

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
 * on when not every one, and the issue of a known gap. The first six run on every execution.
 * Ordered steps' run on Cascade alone, the one execution that offers it (`ordered-steps-cascade`),
 * through Lab's direct runner, on the ordinary Runtime: no Gate keeps a tool from its replies, and
 * none is offered. Farewell-free closings are left to the property-based oracle
 * (worker/runtime-core/run/histories.test.ts), and the page's microphone switch-off to its unit
 * and keyless tests.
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
    id: "ordered-steps-progression",
    title: "5. Ordered steps move on step by step, with no leaked words",
    runtime: "tools",
    executions: ["cascade"],
  },
  {
    id: "ordered-steps-early-stop",
    title: "5. Ordered steps stop early when the participant asks",
    runtime: "tools",
    executions: ["cascade"],
  },
] as const satisfies readonly Readonly<{
  id: string;
  title: string;
  runtime: RuntimeName;
  /** The executions it runs on, when not every one: outside them, it is no scenario at all. */
  executions?: readonly ExecutionId[];
  /** The issue of a known gap: the test fails until it is fixed, so no default run includes it. */
  knownGap?: number;
}>[];

export type Scenario = (typeof scenarios)[number];

export type ScenarioId = Scenario["id"];

/**
 * The scenarios an execution runs, in the suite's order: every execution's, and those scoped to
 * it. A scenario scoped elsewhere is neither run nor counted on it.
 */
export const scenariosOf = (execution: ExecutionId): readonly Scenario[] =>
  scenarios.filter(
    (scenario) => !("executions" in scenario) || scenario.executions.some((id) => id === execution),
  );

/** Whether `scenario` is a known gap, which runs only when asked for (`VOICE_KNOWN_GAPS=1`). */
export const isKnownGap = (scenario: Scenario) => "knownGap" in scenario;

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
  const scenario =
    execution === undefined
      ? undefined
      : scenariosOf(execution).find((candidate) => tags.includes(`@${candidate.id}`));

  return execution === undefined || scenario === undefined ? undefined : { execution, scenario };
}
