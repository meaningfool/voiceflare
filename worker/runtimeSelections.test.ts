import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { Effect, Redacted } from "effect";
import { expect, it } from "vitest";
import { fullRuntime } from "./runtime.local.ts";
import { runtimeOperations, type RuntimeOperations } from "./runtimeWorker.ts";
import { readRuntimeCredentials } from "./runtime/types.ts";
import { overTheBridge } from "./runtime/testing/rpcBridge.ts";
import { answer, runtimeStub, type Answer } from "./runtime/testing/runtimeStub.ts";
import {
  conversationInputSamples,
  withoutFarewell,
} from "./runtime-core/designs/api/inputSamples.testing.ts";
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { hostedCascadeOn } from "./runtime-core/host/executions/cascade.ts";
import { hostedGeminiLiveOn } from "./runtime-core/host/executions/geminiLive.ts";
import { hostedRealtimeOn } from "./runtime-core/host/executions/realtime.ts";
import { cascadeStandIn } from "./providers/cascade/testing/standIn.ts";
import { geminiLiveStandIn } from "./providers/geminiLive/testing/standIn.ts";
import { realtimeStandInDriver } from "./providers/openaiRealtime/testing/standInDriver.ts";
import { selectionCatalog } from "./runtime-core/host/selections.ts";
import { providerLedRealtimeSelection } from "./shared/contracts/conversationSelection.ts";
import type { RuntimeRefused } from "./shared/contracts/runtime.ts";
import type { RuntimeStartExecution } from "./shared/contracts/runtimeStart.ts";
import {
  cascadeEntry,
  geminiLiveEntry,
  orderedStepsCascadeEntry,
  realtimeEntry,
} from "./shared/testing/catalogEntries.ts";

/**
 * The Runtime worker's catalog, served before any Run: the combinations it lists with their
 * ids, whether each can start, and its check of a selection's input and settings, which
 * answers as Start decides. Each is Runtime's method, called over RPC as Lab's typed stub calls
 * it, and answered at once: Runtime reaches no provider and no other I/O for it.
 */

/** Runtime's credentials in its environment, as the tests set them. */
type RuntimeCredentials = Readonly<{
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  SONIOX_API_KEY?: string;
  CEREBRAS_API_KEY?: string;
  GRADIUM_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
}>;

/** The credentials as Runtime holds them, each `Redacted`. */
const held = (credentials: RuntimeCredentials) =>
  Object.fromEntries(
    Object.entries(credentials).map(([name, key]) => [name, Redacted.make(key)] as const),
  );

/**
 * One of Runtime's own operations, answered at once: `runSync` throws for an Effect that awaits
 * anything, so an operation answered this way reached no provider and no other I/O.
 */
function atOnce<Value>(call: Effect.Effect<Value, RuntimeRefused>): Answer<Value> {
  return Effect.runSync(
    call.pipe(
      Effect.map((value): Answer<Value> => ({ value })),
      Effect.catch(({ status, error }) => Effect.succeed({ refused: { status, error } })),
    ),
  );
}

/**
 * Runtime's own operations with these credentials, as Lab's typed stub reaches them over RPC: the
 * full Runtime's, unless a test declares another.
 */
function runtimeWith(env: RuntimeCredentials, declaration = fullRuntime) {
  const operations = runtimeOperations(declaration, Effect.succeed(held(env)));

  return runtimeStub<RuntimeOperations>({
    listConversationSelections: () => overTheBridge(operations.listConversationSelections()),
    checkConversationInput: (check: Parameters<RuntimeOperations["checkConversationInput"]>[0]) =>
      overTheBridge(operations.checkConversationInput(check)),
    checkConnection: (request: Parameters<RuntimeOperations["checkConnection"]>[0]) =>
      overTheBridge(operations.checkConnection(request)),
    checkHealth: () => overTheBridge(operations.checkHealth()),
  });
}

// Runtime's credentials when it has every one a registered provider declares.
const allCredentials = {
  OPENAI_API_KEY: "sk-test",
  GEMINI_API_KEY: "AIza-test",
  SONIOX_API_KEY: "soniox-test",
  CEREBRAS_API_KEY: "csk-test",
  GRADIUM_API_KEY: "gd-test",
  TYPESAFE_API_KEY: "typesafe-test",
};

/** Runtime's catalog over RPC, which Runtime answers at once, as its own operation lists it. */
async function discover(env: RuntimeCredentials = allCredentials) {
  const catalog = await Effect.runPromise(runtimeWith(env).listConversationSelections());

  expect({ value: catalog }).toEqual(
    atOnce(runtimeOperations(fullRuntime, Effect.succeed(held(env))).listConversationSelections()),
  );

  return catalog;
}

// Runtime's catalog, written out (`worker/shared/testing/catalogEntries.ts`): each entry's
// parts, its providers' settings as strict JSON Schemas, the settings they recommend and their
// languages, and the Start's settings whole. Lab's page tests read the same entries.
it("discovers the provider-led combinations on Realtime, Gemini Live and Cascade, and ordered steps on Cascade alone, without native acquisition", async () => {
  const held = { soniox: true, cerebras: true, gradium: true, openai: true, typesafe: true };

  expect(await discover()).toEqual({
    selections: [
      realtimeEntry({ held: true }),
      geminiLiveEntry({ held: true }),
      cascadeEntry(held),
      orderedStepsCascadeEntry(held),
    ],
  });
});

// Ordered steps observes, so Cascade offers it a fourth part, its decision model, and provider-led
// keeps three: each combination's parts are its own.
it("offers ordered steps on Cascade four parts, the decision model fourth after the model, and provider-led three, never ordered steps on Realtime or Gemini Live", async () => {
  const { selections } = await discover();

  expect(
    selections.map(({ id, inputContract, connectionProfiles, parts }) => [
      id,
      inputContract,
      connectionProfiles,
      parts.map(({ part }) => part),
    ]),
  ).toEqual([
    ["provider-led-realtime", "provider-led-input/v1", ["realtime-v1"], ["model"]],
    ["provider-led-gemini-live", "provider-led-input/v1", ["ws-media-v1"], ["model"]],
    [
      "provider-led-cascade",
      "provider-led-input/v1",
      ["ws-media-v1"],
      ["speechInput", "languageModel", "speechOutput"],
    ],
    [
      "ordered-steps-cascade",
      "ordered-steps-input/v1",
      ["ws-media-v1"],
      ["speechInput", "languageModel", "decisionModel", "speechOutput"],
    ],
  ]);

  const orderedSteps = selections.find(({ id }) => id === "ordered-steps-cascade");
  expect(
    orderedSteps?.parts
      .find(({ part }) => part === "decisionModel")
      ?.providers.map(({ provider, recommended }) => [provider, recommended]),
  ).toEqual([
    ["cerebras", { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "none" }],
    ["openai", { provider: "openai", model: "gpt-5.4-mini-2026-03-17", reasoningEffort: "none" }],
    ["typesafe", { provider: "typesafe", model: "jev-latest", threshold: 0.5 }],
  ]);
  // Cerebras's decision model stays the one the whole recommended settings name, so that a
  // Runtime without TypeSafe's key recommends a decision model it can start.
  expect(orderedSteps?.executionSettings.recommended).toMatchObject({
    decisionModel: { provider: "cerebras" },
  });
  expect(
    orderedSteps?.usage.filter(({ componentRole }) => componentRole === "decision_model"),
  ).toEqual(
    ["cerebras", "openai", "typesafe"].flatMap((provider) =>
      ["input_text", "output_text"].map((measure) => ({
        componentRole: "decision_model",
        provider,
        measure,
        unit: "token",
      })),
    ),
  );
  expect(
    selections
      .filter(({ id }) => id !== "ordered-steps-cascade")
      .flatMap(({ usage }) => usage)
      .filter(({ componentRole }) => componentRole === "decision_model"),
  ).toEqual([]);
});

// Each listed combination starts as Runtime starts it: its selection resolves to a valid
// definition with every state covered, each declared connection profile has a setup, its usage
// declarations are complete, each one once, and are what Runtime publishes, and its input check
// accepts its format's sample and refuses every other format's.
// Whether each combination can start follows Runtime's credentials: each provider needs the
// credential it declares, and a part needs one provider's, on the stand-ins too. The catalog
// lists every part whatever Runtime holds, and names each key Runtime holds, never its value.
const cascadeParts = ["speechInput", "languageModel", "speechOutput"];
const orderedStepsParts = ["speechInput", "languageModel", "decisionModel", "speechOutput"];

it.each([
  [{}, [["model"], ["model"], cascadeParts, orderedStepsParts]],
  [{ OPENAI_API_KEY: "" }, [["model"], ["model"], cascadeParts, orderedStepsParts]],
  [{ GEMINI_API_KEY: "AIza-test" }, [["model"], [], cascadeParts, orderedStepsParts]],
  [
    { SONIOX_API_KEY: "soniox-test" },
    [["model"], ["model"], ["languageModel"], ["languageModel", "decisionModel"]],
  ],
  // OpenAI's key serves Realtime and Cascade's models; Gradium's both of its speech parts.
  [{ OPENAI_API_KEY: "sk-test", GRADIUM_API_KEY: "gd-test" }, [[], ["model"], [], []]],
  // TypeSafe's key serves ordered steps' decision model, and no other part.
  [
    { SONIOX_API_KEY: "soniox-test", TYPESAFE_API_KEY: "typesafe-test" },
    [["model"], ["model"], ["languageModel"], ["languageModel"]],
  ],
  [allCredentials, [[], [], [], []]],
])("reports which combinations can start with credentials %j", async (env, unservedParts) => {
  const catalog = await discover(env);
  const holds = (name: string) =>
    Object.entries(env).some(([key, value]) => key === name && value !== "");
  const cascadeHeld = {
    soniox: holds("SONIOX_API_KEY"),
    cerebras: holds("CEREBRAS_API_KEY"),
    gradium: holds("GRADIUM_API_KEY"),
    openai: holds("OPENAI_API_KEY"),
    typesafe: holds("TYPESAFE_API_KEY"),
  };
  expect(catalog.selections).toEqual([
    realtimeEntry({ held: holds("OPENAI_API_KEY") }),
    geminiLiveEntry({ held: holds("GEMINI_API_KEY") }),
    cascadeEntry(cascadeHeld),
    orderedStepsCascadeEntry(cascadeHeld),
  ]);

  const unserved = catalog.selections.map(({ parts }) =>
    parts
      .filter(({ providers }) => !providers.some(({ held: isHeld }) => isHeld))
      .map(({ part }) => part),
  );

  expect(unserved).toEqual(unservedParts);
  expect(JSON.stringify(catalog)).not.toMatch(
    /sk-test|AIza-test|soniox-test|csk-test|gd-test|typesafe-test/,
  );
});

// A local build's stand-ins read no key, but Runtime reports and checks their combinations by the
// same credentials as on the providers: the local stage binds placeholders for them
// (`stack/environment.ts`).
it("reports and checks every combination on the stand-ins by the credentials Runtime holds, as on the providers", async () => {
  const cascadeOnStandIn = hostedCascadeOn({ connection: cascadeStandIn });
  const onStandIns = declareRuntime({
    "provider-led": [
      hostedRealtimeOn({ driver: realtimeStandInDriver }),
      hostedGeminiLiveOn({ connection: geminiLiveStandIn }),
      cascadeOnStandIn,
    ],
    "ordered-steps": [cascadeOnStandIn],
  });

  expect(selectionCatalog(onStandIns, {}).selections).toEqual([
    realtimeEntry({ held: false }),
    geminiLiveEntry({ held: false }),
    cascadeEntry({ soniox: false, cerebras: false }),
    orderedStepsCascadeEntry({ soniox: false, cerebras: false }),
  ]);
  expect(selectionCatalog(onStandIns, held(allCredentials)).selections).toEqual(
    selectionCatalog(fullRuntime, held(allCredentials)).selections,
  );

  const checkWith = (credentials: RuntimeCredentials) =>
    Promise.all(
      entries.map(({ id, selection, inputContract }) =>
        answer(
          runtimeWith(credentials, onStandIns).checkConversationInput({
            selection,
            agentInput: conversationInputSamples[inputContract],
            executionSettings: caseOf(id).accepted,
            language: "en",
          }),
        ),
      ),
    );

  expect(await checkWith({})).toEqual(
    entries.map(({ id }) => ({
      refused: { status: 400, error: `missing_credentials:${caseOf(id).keys.join(",")}` },
    })),
  );
  expect(await checkWith(allCredentials)).toEqual(entries.map(() => ({ value: null })));
});

/** The Runtime worker's catalog entries, as it lists them. */
const { selections: entries } = await Effect.runPromise(
  runtimeWith({}).listConversationSelections(),
);

it.each(entries)(
  "lists catalog entry $id with its conversation's records, each warning and usage entry once",
  ({ id, selection, usage, warnings }) => {
    // Its conversation is provider-led, the one whose records Lab and the voice suite read, or
    // ordered steps, on Cascade alone, both at their first version.
    expect(selection.conversation).toEqual(
      id === "ordered-steps-cascade"
        ? { id: "ordered-steps", version: 1 }
        : providerLedRealtimeSelection.conversation,
    );
    expect(new Set(warnings).size).toBe(warnings.length);
    expect(usage.length).toBeGreaterThan(0);
    expect(new Set(usage.map((declaration) => JSON.stringify(declaration))).size).toBe(
      usage.length,
    );
  },
);

// Applications ask this check before starting a Run; it answers as Runtime decides at start.
async function checkInput(
  body: Readonly<{
    selection?: object;
    agentInput?: RuntimeStartExecution["agentInput"] | undefined;
    executionSettings?: object | undefined;
    language?: unknown;
    extra?: boolean;
  }>,
  env: RuntimeCredentials = allCredentials,
) {
  return answer(runtimeWith(env).checkConversationInput(body));
}

/** A selection as its catalog entry names it: `<conversation>-<execution>`. */
type Named = Readonly<{
  conversation: Readonly<{ id: string }>;
  execution: Readonly<{ id: string }>;
}>;

const entryIdOf = (selection: Named) => `${selection.conversation.id}-${selection.execution.id}`;

/** The settings each combination recommends, as its catalog entry publishes them. */
const recommendedOf = (selection: Named) => {
  const entry = entries.find(({ id }) => id === entryIdOf(selection));

  if (entry === undefined) throw new Error(`no catalog entry for ${entryIdOf(selection)}`);

  return entry.executionSettings.recommended;
};

/** A check of a selection's input with its combination's recommended settings, in English. */
const checkOf = (selection: Named) => ({
  executionSettings: recommendedOf(selection),
  language: "en",
});

const geminiLiveSelection = {
  conversation: { id: "provider-led", version: 1 },
  execution: { id: "gemini-live", version: 1 },
};

it("checks a selection's input at once, accepted or refused, with no I/O", () => {
  const check = {
    selection: providerLedRealtimeSelection,
    agentInput: withoutFarewell,
    executionSettings: {
      model: "gpt-realtime-2.1",
      reasoningEffort: "low",
      voice: "marin",
      speed: 1,
      inputNoiseReduction: "far_field",
      semanticVadEagerness: "low",
      maxOutputTokens: 700,
      truncation: "auto",
    },
    language: "en",
  };

  expect([
    atOnce(
      runtimeOperations(fullRuntime, Effect.succeed(held(allCredentials))).checkConversationInput(
        check,
      ),
    ),
    atOnce(runtimeOperations(fullRuntime, Effect.succeed({})).checkConversationInput(check)),
  ]).toEqual([
    { value: null },
    { refused: { status: 400, error: "missing_credentials:OPENAI_API_KEY" } },
  ]);
});

it.each(entries)(
  "checks catalog entry $id's input as Runtime does at start",
  async ({ selection, inputContract }) => {
    const choices = checkOf(selection);

    expect(
      await checkInput({
        selection,
        agentInput: conversationInputSamples[inputContract],
        ...choices,
      }),
    ).toEqual({ value: null });

    const otherFormats = Object.entries(conversationInputSamples).filter(
      ([format]) => format !== inputContract,
    );

    for (const [, other] of otherFormats)
      expect(await checkInput({ selection, agentInput: other, ...choices })).toEqual({
        refused: { status: 400, error: "invalid_conversation_input" },
      });

    // An excess property is refused.
    expect(
      await checkInput({ selection, agentInput: { ...withoutFarewell, extra: true }, ...choices }),
    ).toEqual({ refused: { status: 400, error: "invalid_conversation_input" } });
  },
);

// Realtime takes only its own settings, every one, as Lab sends them.
const labRealtimeSettings = {
  model: "gpt-realtime-2",
  reasoningEffort: "none",
  voice: "cedar",
  speed: 1.25,
  inputNoiseReduction: "off",
  semanticVadEagerness: "high",
  maxOutputTokens: "inf",
  truncation: "disabled",
};

// Gemini Live takes its own settings, every one, as Lab sends them.
const labGeminiLiveSettings = {
  model: "gemini-4-live",
  voice: "Charon",
  endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
  silenceDurationMs: 1_500,
};

// Cascade takes every part's settings, every one, as Lab sends them.
const labCascadeSettings = {
  speechInput: {
    provider: "soniox",
    model: "stt-rt-v6",
    endpointSensitivity: 0.2,
    maxEndpointDelayMs: 1_500,
    endpointLatencyAdjustmentLevel: 2,
  },
  languageModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "medium" },
  speechOutput: { provider: "soniox", model: "tts-rt-v2", voice: "Manon" },
};

// Ordered steps on Cascade takes the same parts' settings and its decision model's.
const labOrderedStepsSettings = {
  ...labCascadeSettings,
  decisionModel: { provider: "openai", model: "gpt-5.4-mini-2026-03-17", reasoningEffort: "none" },
};

/**
 * Each combination's settings as an application sends them, those it refuses, and its keys, by
 * its catalog entry's id.
 */
const executionCases: Readonly<
  Record<
    string,
    Readonly<{ accepted: object; refused: readonly object[]; keys: readonly string[] }>
  >
> = {
  "provider-led-realtime": {
    accepted: labRealtimeSettings,
    refused: [
      { ...labRealtimeSettings, speed: 2 },
      { ...labRealtimeSettings, reasoningEffort: "extreme" },
      { ...labRealtimeSettings, extra: true },
      labGeminiLiveSettings,
    ],
    keys: ["OPENAI_API_KEY"],
  },
  "provider-led-gemini-live": {
    accepted: labGeminiLiveSettings,
    refused: [
      labRealtimeSettings,
      { ...labGeminiLiveSettings, extra: true },
      { ...labGeminiLiveSettings, model: "gemini-2.5-flash" },
      { ...labGeminiLiveSettings, voice: "marin" },
      { ...labGeminiLiveSettings, silenceDurationMs: 200 },
      { ...labGeminiLiveSettings, silenceDurationMs: 6_000 },
      { ...labGeminiLiveSettings, reasoningEffort: "low" },
    ],
    keys: ["GEMINI_API_KEY"],
  },
  "provider-led-cascade": {
    accepted: labCascadeSettings,
    refused: [
      labGeminiLiveSettings,
      // Provider-led does not observe: it takes no decision model.
      labOrderedStepsSettings,
      { ...labCascadeSettings, extra: true },
      {
        ...labCascadeSettings,
        speechInput: { ...labCascadeSettings.speechInput, provider: "gradium" },
      },
      {
        ...labCascadeSettings,
        speechInput: { ...labCascadeSettings.speechInput, maxEndpointDelayMs: 4_000 },
      },
      {
        ...labCascadeSettings,
        languageModel: { ...labCascadeSettings.languageModel, reasoningEffort: "xhigh" },
      },
      {
        ...labCascadeSettings,
        speechOutput: { ...labCascadeSettings.speechOutput, voice: "marin" },
      },
      {
        ...labCascadeSettings,
        speechOutput: { ...labCascadeSettings.speechOutput, speed: 1 },
      },
    ],
    keys: ["SONIOX_API_KEY", "CEREBRAS_API_KEY"],
  },
  "ordered-steps-cascade": {
    accepted: labOrderedStepsSettings,
    refused: [
      // Ordered steps observes: it needs a decision model, whether its input asks it or not.
      labCascadeSettings,
      { ...labOrderedStepsSettings, extra: true },
      {
        ...labOrderedStepsSettings,
        decisionModel: { ...labOrderedStepsSettings.decisionModel, reasoningEffort: "low" },
      },
      {
        ...labOrderedStepsSettings,
        decisionModel: { ...labOrderedStepsSettings.decisionModel, reasoningEffort: "minimal" },
      },
      {
        ...labOrderedStepsSettings,
        decisionModel: { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "medium" },
      },
      {
        ...labOrderedStepsSettings,
        decisionModel: { provider: "gradium", model: "default", reasoningEffort: "none" },
      },
      {
        ...labOrderedStepsSettings,
        decisionModel: { provider: "typesafe", model: "jev-latest", threshold: 1.01 },
      },
    ],
    // Cerebras speaks and OpenAI decides: each chosen provider's key, each once.
    keys: ["SONIOX_API_KEY", "CEREBRAS_API_KEY", "OPENAI_API_KEY"],
  },
};

const caseOf = (entryId: string) => {
  const found = executionCases[entryId];

  if (found === undefined) throw new Error(`no settings case for ${entryId}`);

  return found;
};

it.each(entries)(
  "checks the Start's execution settings for catalog entry $id as its execution does at start",
  async ({ selection, inputContract, executionSettings: declared }) => {
    const agentInput = conversationInputSamples[inputContract];
    const accepted = { value: null };
    const refused = { refused: { status: 400, error: "invalid_execution_settings" } };
    const settings = caseOf(entryIdOf(selection));
    const check = (choices: Readonly<{ executionSettings?: object }>) =>
      checkInput({ selection, agentInput, ...choices, language: "en" });

    expect(await check({ executionSettings: settings.accepted })).toEqual(accepted);
    // The settings the catalog recommends are a Start's as they are.
    expect(await check({ executionSettings: declared.recommended })).toEqual(accepted);

    for (const executionSettings of settings.refused)
      expect(await check({ executionSettings })).toEqual(refused);

    // Runtime picks no setting on the caller's behalf: a check without its settings, or without
    // any one of them, is refused.
    expect(await check({})).toEqual(refused);
    expect(await check({ executionSettings: {} })).toEqual(refused);

    for (const left of Object.keys(declared.recommended))
      expect(
        await check({
          executionSettings: Object.fromEntries(
            Object.entries(declared.recommended).filter(([setting]) => setting !== left),
          ),
        }),
      ).toEqual(refused);

    expect(
      await checkInput(
        { selection, agentInput, executionSettings: settings.accepted, language: "en" },
        {},
      ),
    ).toEqual({
      refused: { status: 400, error: `missing_credentials:${settings.keys.join(",")}` },
    });
  },
);

// A language's syntax is Runtime's to check; its support, and a voice's in it, each execution's.
it.each(entries)(
  "checks the Start's language for catalog entry $id as its execution does at start",
  async ({ selection, inputContract }) => {
    const { executionSettings } = checkOf(selection);
    const check = (choice: Readonly<{ language?: unknown }>) =>
      checkInput({
        selection,
        agentInput: conversationInputSamples[inputContract],
        executionSettings,
        ...choice,
      });

    for (const language of ["en", "fr", "EN", "Fr"])
      expect(await check({ language })).toEqual({ value: null });

    for (const language of ["de", "fr-FR", "en-GB", "zh-Hant-TW"])
      expect(await check({ language })).toEqual({
        refused: { status: 400, error: `unsupported_language:${language}` },
      });

    expect(await check({})).toEqual({ refused: { status: 400, error: "invalid_language" } });

    for (const language of ["", "english", "en_US", 42, null])
      expect(await check({ language })).toEqual({
        refused: { status: 400, error: "invalid_language" },
      });
  },
);

it.each(entries)(
  "refuses catalog entry $id when Runtime lacks its provider's key, as at start",
  async ({ selection, inputContract }) => {
    const agentInput = conversationInputSamples[inputContract];
    const { keys } = caseOf(entryIdOf(selection));
    const executionSettings = caseOf(entryIdOf(selection)).accepted;
    const body = { selection, agentInput, executionSettings, language: "en" };

    for (const key of keys)
      expect(await checkInput(body, { ...allCredentials, [key]: "" })).toEqual({
        refused: { status: 400, error: `missing_credentials:${key}` },
      });

    expect(await checkInput(body, {})).toEqual({
      refused: { status: 400, error: `missing_credentials:${keys.join(",")}` },
    });
  },
);

const cascadeSelection = {
  conversation: { id: "provider-led", version: 1 },
  execution: { id: "cascade", version: 1 },
};

// Cascade's second providers, each part's on its own: Gradium's speech-to-text and
// text-to-speech and OpenAI's model, every setting of each, as Lab sends them.
const gradiumSpeechInput = {
  provider: "gradium",
  model: "default",
  delayInFrames: 12,
  turnHorizon: 1,
  turnThreshold: 0.7,
  turnSteps: 4,
};
const openaiLanguageModel = {
  provider: "openai",
  model: "gpt-5.4-mini-2026-03-17",
  reasoningEffort: "minimal",
};
const gradiumSpeechOutput = { provider: "gradium", model: "default", voice: "Everly" };

/** Cascade's settings as a test sends them: one group per part, each as written. */
type CascadeSettingsCase = Readonly<{
  speechInput: object;
  languageModel: object;
  speechOutput: object;
}>;

it("checks Cascade's settings on each part's second provider, and needs only the chosen providers' keys", async () => {
  const agentInput = conversationInputSamples["provider-led-input/v1"];
  const check = (
    executionSettings: CascadeSettingsCase,
    language = "en",
    env: RuntimeCredentials = allCredentials,
  ) => checkInput({ selection: cascadeSelection, agentInput, executionSettings, language }, env);
  const sonioxed = labCascadeSettings;
  const second = {
    speechInput: gradiumSpeechInput,
    languageModel: openaiLanguageModel,
    speechOutput: gradiumSpeechOutput,
  };

  // Every reasoning effort OpenAI takes, `none` included, and any mix of each part's providers.
  for (const reasoningEffort of ["none", "minimal", "low", "medium", "high", "xhigh"])
    expect(
      await check({ ...second, languageModel: { ...openaiLanguageModel, reasoningEffort } }),
    ).toEqual({ value: null });

  for (const mixed of [
    { ...sonioxed, speechInput: gradiumSpeechInput },
    { ...sonioxed, languageModel: openaiLanguageModel },
    { ...sonioxed, speechOutput: gradiumSpeechOutput },
    { ...second, speechOutput: sonioxed.speechOutput },
  ])
    expect(await check(mixed)).toEqual({ value: null });

  const refused = { refused: { status: 400, error: "invalid_execution_settings" } };

  for (const speechInput of [
    { ...gradiumSpeechInput, delayInFrames: 9 },
    { ...gradiumSpeechInput, turnHorizon: 1.5 },
    { ...gradiumSpeechInput, turnThreshold: 1.2 },
    { ...gradiumSpeechInput, turnSteps: 0 },
    { ...gradiumSpeechInput, turnSteps: 11 },
    { ...gradiumSpeechInput, turnSteps: 2.5 },
    { ...gradiumSpeechInput, model: "stt-rt-v6" },
    { ...sonioxed.speechInput, provider: "gradium" },
    Object.fromEntries(Object.entries(gradiumSpeechInput).filter(([key]) => key !== "turnSteps")),
  ])
    expect(await check({ ...second, speechInput })).toEqual(refused);

  for (const languageModel of [
    { ...openaiLanguageModel, reasoningEffort: "extreme" },
    { ...openaiLanguageModel, model: "qwen-3.8-27b" },
    // No output cap, and no stored prompt: literal instructions only.
    { ...openaiLanguageModel, maxOutputTokens: 1_000 },
    { ...openaiLanguageModel, prompt: { id: "pmpt_1" } },
  ])
    expect(await check({ ...second, languageModel })).toEqual(refused);

  for (const speechOutput of [
    { ...gradiumSpeechOutput, voice: "Adrian" },
    { ...gradiumSpeechOutput, model: "tts-rt-v2" },
    { ...sonioxed.speechOutput, provider: "gradium" },
  ])
    expect(await check({ ...second, speechOutput })).toEqual(refused);

  // Each of Gradium's voices speaks one language: Everly English, Manon French. Soniox's voices
  // speak both.
  expect(await check(second, "fr")).toEqual({
    refused: { status: 400, error: "unsupported_voice:Everly:fr" },
  });
  expect(
    await check({ ...second, speechOutput: { ...gradiumSpeechOutput, voice: "Manon" } }, "en"),
  ).toEqual({ refused: { status: 400, error: "unsupported_voice:Manon:en" } });
  expect(
    await check({ ...second, speechOutput: { ...gradiumSpeechOutput, voice: "Manon" } }, "FR"),
  ).toEqual({ value: null });
  expect(await check(second, "de")).toEqual({
    refused: { status: 400, error: "unsupported_language:de" },
  });

  // A Run needs its chosen providers' keys, and no other.
  expect(
    await check(second, "en", { GRADIUM_API_KEY: "gd-test", OPENAI_API_KEY: "sk-test" }),
  ).toEqual({ value: null });
  expect(await check(second, "en", {})).toEqual({
    refused: { status: 400, error: "missing_credentials:GRADIUM_API_KEY,OPENAI_API_KEY" },
  });
  expect(
    await check({ ...sonioxed, speechOutput: gradiumSpeechOutput }, "en", {
      SONIOX_API_KEY: "soniox-test",
      CEREBRAS_API_KEY: "csk-test",
    }),
  ).toEqual({ refused: { status: 400, error: "missing_credentials:GRADIUM_API_KEY" } });
});

// TypeSafe's Jev decides ordered steps with its own settings, a threshold rather than a reasoning
// effort, and needs TypeSafe's key, which a Runtime without it lacks for Jev alone.
it("checks ordered steps' decision model on TypeSafe's Jev, its threshold from 0 to 1, and refuses it without TypeSafe's key while Cerebras's still starts", async () => {
  const selection = {
    conversation: { id: "ordered-steps", version: 1 },
    execution: { id: "cascade", version: 1 },
  };
  const agentInput = conversationInputSamples["ordered-steps-input/v1"];
  const jev = { provider: "typesafe", model: "jev-latest", threshold: 0.5 };
  const check = (
    decisionModel: Readonly<{
      provider: string;
      model: string;
      threshold?: number | string;
      reasoningEffort?: string;
    }>,
    env: RuntimeCredentials = allCredentials,
  ) =>
    checkInput(
      {
        selection,
        agentInput,
        executionSettings: { ...labCascadeSettings, decisionModel },
        language: "en",
      },
      env,
    );

  for (const threshold of [0, 0.5, 0.9, 1])
    expect(await check({ ...jev, threshold })).toEqual({ value: null });

  for (const decisionModel of [
    { ...jev, threshold: -0.01 },
    { ...jev, threshold: 1.01 },
    { ...jev, threshold: "0.5" },
    { provider: "typesafe", model: "jev-latest" },
    { ...jev, model: "jev-preview" },
    { ...jev, reasoningEffort: "none" },
    { provider: "typesafe", model: "jev-latest", reasoningEffort: "none" },
  ])
    expect(await check(decisionModel)).toEqual({
      refused: { status: 400, error: "invalid_execution_settings" },
    });

  // Without TypeSafe's key, Jev is refused for that key alone, and Cerebras's decision model, the
  // one the catalog recommends, still starts.
  const withoutTypesafe = { ...allCredentials, TYPESAFE_API_KEY: "" };
  expect(await check(jev, withoutTypesafe)).toEqual({
    refused: { status: 400, error: "missing_credentials:TYPESAFE_API_KEY" },
  });
  expect(
    await check(
      { provider: "cerebras", model: "qwen-3.8-27b", reasoningEffort: "none" },
      withoutTypesafe,
    ),
  ).toEqual({ value: null });
  expect(await check(jev, { SONIOX_API_KEY: "soniox-test", CEREBRAS_API_KEY: "csk-test" })).toEqual(
    { refused: { status: 400, error: "missing_credentials:TYPESAFE_API_KEY" } },
  );
  expect(
    await check(jev, {
      SONIOX_API_KEY: "soniox-test",
      CEREBRAS_API_KEY: "csk-test",
      TYPESAFE_API_KEY: "typesafe-test",
    }),
  ).toEqual({ value: null });
});

it("refuses a Gemini Live conversation that would not fit one Gemini session, before any socket", async () => {
  const selection = geminiLiveSelection;
  const choices = checkOf(selection);
  const refused = { refused: { status: 400, error: "invalid_conversation_input" } };

  // Its duration and closing cap, 45 s when it names none, must stay under 10 minutes.
  expect(
    await checkInput({
      selection,
      agentInput: { ...withoutFarewell, durationMs: 555_000 },
      ...choices,
    }),
  ).toEqual(refused);
  expect(
    await checkInput({
      selection,
      agentInput: { ...withoutFarewell, durationMs: 554_999 },
      ...choices,
    }),
  ).toEqual({ value: null });
  expect(
    await checkInput({
      selection,
      agentInput: { ...withoutFarewell, durationMs: 540_000, maximumClosingDurationMs: 60_000 },
      ...choices,
    }),
  ).toEqual(refused);

  // Realtime has no such limit.
  expect(
    await checkInput({
      selection: providerLedRealtimeSelection,
      agentInput: { ...withoutFarewell, durationMs: 900_000 },
      ...checkOf(providerLedRealtimeSelection),
    }),
  ).toEqual({ value: null });
});

it("refuses a selection Runtime does not list, and a malformed check", async () => {
  const agentInput = withoutFarewell;
  const choices = checkOf(providerLedRealtimeSelection);

  for (const selection of [
    {
      conversation: { id: "unknown-conversation", version: 1 },
      execution: { id: "realtime", version: 1 },
    },
    {
      conversation: { id: "provider-led", version: 2 },
      execution: { id: "realtime", version: 1 },
    },
    {
      conversation: { id: "provider-led", version: 1 },
      execution: { id: "unknown-execution", version: 1 },
    },
  ])
    expect(await checkInput({ selection, agentInput, ...choices })).toEqual({
      refused: { status: 400, error: "conversation_selection_unavailable" },
    });

  // Ordered steps runs on Cascade alone: Realtime and Gemini Live reply on their own.
  for (const execution of ["realtime", "gemini-live"])
    expect(
      await checkInput({
        selection: {
          conversation: { id: "ordered-steps", version: 1 },
          execution: { id: execution, version: 1 },
        },
        agentInput: conversationInputSamples["ordered-steps-input/v1"],
        ...choices,
      }),
    ).toEqual({ refused: { status: 400, error: "conversation_selection_unavailable" } });

  for (const body of [
    { agentInput, ...choices },
    { selection: providerLedRealtimeSelection, ...choices },
    { selection: { conversation: { id: "provider-led" } }, agentInput, ...choices },
    { selection: providerLedRealtimeSelection, agentInput, ...choices, extra: true },
  ])
    expect(await checkInput(body)).toEqual({
      refused: { status: 400, error: "invalid_conversation_input_check" },
    });
});

it("Runtime's credentials print, log and serialize as <redacted>, each key's value kept for its driver", () => {
  const credentials = readRuntimeCredentials(held(allCredentials), [
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "SONIOX_API_KEY",
    "CEREBRAS_API_KEY",
    "GRADIUM_API_KEY",
    "TYPESAFE_API_KEY",
  ]);
  const keys = Object.values(allCredentials);

  for (const shown of [
    inspect(credentials),
    JSON.stringify(credentials),
    String(credentials.OPENAI_API_KEY),
  ]) {
    expect(shown).toContain("<redacted>");
    expect(keys.filter((key) => shown.includes(key))).toEqual([]);
  }

  expect(
    Object.fromEntries(
      Object.entries(credentials).map(([name, key]) => [name, Redacted.value(key)]),
    ),
  ).toEqual(allCredentials);
});

// Runtime's check of a connection before any Run, as an application asks it before it creates one:
// the setup of the first declared execution that accepts the profile and can start decodes the
// input and answers with its fingerprint, for `realtime-v1` the SHA-256 of the SDP offer, which
// must offer audio alone. No Run starts, and no provider is reached.
const sdpOffer =
  "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

const realtimeConnection = (input: Readonly<{ sdp: string }>) => ({
  profile: "realtime-v1",
  connection: { exchangeId: "exchange-connection-check", input },
});

const wsMediaConnection = {
  profile: "ws-media-v1",
  connection: { exchangeId: "exchange-connection-check" },
};

it("checks a connection before any Run: a Realtime offer answers with its SHA-256, and ws-media-v1 is accepted by the first of its executions that can start", async () => {
  expect(
    await answer(
      runtimeWith(allCredentials).checkConnection(realtimeConnection({ sdp: sdpOffer })),
    ),
  ).toEqual({
    value: {
      profile: "realtime-v1",
      fingerprint: createHash("sha256").update(sdpOffer).digest("hex"),
    },
  });
  // Gemini Live, declared first, lacks its key; Cascade, which accepts the same profile, holds
  // its parts'.
  expect(
    await answer(
      runtimeWith({ SONIOX_API_KEY: "soniox-test", CEREBRAS_API_KEY: "csk-test" }).checkConnection(
        wsMediaConnection,
      ),
    ),
  ).toMatchObject({ value: { profile: "ws-media-v1" } });
});

it.each([
  [
    "a profile no declared execution accepts",
    allCredentials,
    { profile: "unlisted-v1", connection: { exchangeId: "exchange-connection-check" } },
    { status: 400, error: "connection_profile_unavailable" },
  ],
  [
    "a request that is no connection exchange",
    allCredentials,
    { profile: "realtime-v1" },
    { status: 400, error: "invalid_connection_request" },
  ],
  [
    "an offer that holds no session description",
    allCredentials,
    realtimeConnection({ sdp: "no session description" }),
    { status: 400, error: "invalid_sdp_offer" },
  ],
  [
    "an offer with a data channel beside its audio",
    allCredentials,
    realtimeConnection({
      sdp: `${sdpOffer}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`,
    }),
    { status: 400, error: "invalid_sdp_offer" },
  ],
  [
    "an offer with video beside its audio",
    allCredentials,
    realtimeConnection({ sdp: `${sdpOffer}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n` }),
    { status: 400, error: "invalid_sdp_offer" },
  ],
  [
    "a session description with no audio section",
    allCredentials,
    realtimeConnection({ sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" }),
    { status: 400, error: "invalid_sdp_offer" },
  ],
  [
    "a Realtime offer without OpenAI's key",
    { OPENAI_API_KEY: "" },
    realtimeConnection({ sdp: sdpOffer }),
    { status: 503, error: "missing_credentials:OPENAI_API_KEY" },
  ],
  [
    "a ws-media-v1 exchange no execution can start, naming what the first one lacks",
    {},
    wsMediaConnection,
    { status: 503, error: "missing_credentials:GEMINI_API_KEY" },
  ],
])("refuses the check of %s", async (_case, env, request, refused) => {
  expect(await answer(runtimeWith(env).checkConnection(request))).toEqual({ refused });
});
