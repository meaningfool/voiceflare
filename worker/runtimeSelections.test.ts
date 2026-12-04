import { afterEach, expect, it, vi } from "vitest";
import { fullRuntime } from "./runtime.local.ts";
import { localRuntimeHarness } from "./runtime/testing/localRuntime.ts";
import { conversationInputSamples } from "./interview/designs/api/inputSamples.testing.ts";
import { hostedCascade } from "./interview/host/cascadeHost.ts";
import { declareRuntime } from "./interview/host/declaration.ts";
import { hostedRealtime } from "./interview/host/realtimeHost.ts";
import { selectionCatalog } from "./interview/host/selections.ts";
import { conversationModules } from "./shared/contracts/conversationRecords.ts";
import {
  conversationInputCheckPath,
  decodeConversationCatalog,
  originalRealtimeSelection,
} from "./shared/contracts/conversationSelection.ts";
import type { InterviewExecution } from "./shared/contracts/runtimeStart.ts";

/**
 * The Runtime worker's catalog, served before any Run: the combinations it lists with package
 * 7's ids, whether each can start, and its check of a selection's input and settings, which
 * answers as Start decides.
 */

const runtimeWorkerTestHarness = localRuntimeHarness(fullRuntime);

afterEach(() => vi.unstubAllGlobals());

/** Runtime's credentials in its environment, as the tests set them. */
type RuntimeCredentials = Readonly<{
  OPENAI_API_KEY?: string;
  SONIOX_API_KEY?: string;
  GRADIUM_API_KEY?: string;
  CEREBRAS_API_KEY?: string;
}>;

// Runtime's credentials when it has every one a registered provider declares.
const allCredentials = {
  OPENAI_API_KEY: "sk-test",
  SONIOX_API_KEY: "soniox-test",
  GRADIUM_API_KEY: "gradium-test",
  CEREBRAS_API_KEY: "cerebras-test",
};

/** Each execution's parts, with each registered provider and the credential it declares. */
type DeclaredParts = readonly (readonly [
  part: string,
  providers: readonly (readonly [provider: string, credential: string])[],
])[];

const realtimeParts: DeclaredParts = [["model", [["openai", "OPENAI_API_KEY"]]]];

const cascadeParts: DeclaredParts = [
  [
    "speechInput",
    [
      ["soniox", "SONIOX_API_KEY"],
      ["gradium", "GRADIUM_API_KEY"],
    ],
  ],
  [
    "languageModel",
    [
      ["cerebras", "CEREBRAS_API_KEY"],
      ["openai", "OPENAI_API_KEY"],
    ],
  ],
  [
    "speechOutput",
    [
      ["soniox", "SONIOX_API_KEY"],
      ["gradium", "GRADIUM_API_KEY"],
    ],
  ],
];

/** The availability the catalog reports for these parts when Runtime holds these credentials. */
function availabilityOf(parts: DeclaredParts, held: readonly string[]) {
  return {
    parts: parts.map(([part, providers]) => ({
      part,
      providers: providers.map(([provider, credential]) => ({
        provider,
        credential,
        held: held.includes(credential),
      })),
    })),
  };
}

const everyKey = Object.keys(allCredentials);
const realtimeAvailability = availabilityOf(realtimeParts, everyKey);
const cascadeAvailability = availabilityOf(cascadeParts, everyKey);

/** A Cascade Start's settings naming these providers, each with its defaults. */
const cascadeProviders = (speechInput: string, languageModel: string, speechOutput: string) => ({
  speechInput: { provider: speechInput },
  languageModel: { provider: languageModel },
  speechOutput: { provider: speechOutput },
});

/** The settings a Start of this selection needs: Cascade names a provider for each part. */
const startSettings = (selection: Readonly<{ execution: Readonly<{ id: string }> }>) =>
  selection.execution.id === "cascade"
    ? { executionSettings: cascadeProviders("soniox", "cerebras", "soniox") }
    : {};

async function discover(env: RuntimeCredentials = allCredentials) {
  const native = vi.fn(() => {
    throw new Error("unexpected_native_acquisition");
  });

  vi.stubGlobal("fetch", native);

  const response = await runtimeWorkerTestHarness.fetch(
    new Request("https://runtime.test/_runtime/conversation-selections"),
    env,
  );

  expect(response.status).toBe(200);
  expect(native).not.toHaveBeenCalled();

  return decodeConversationCatalog(await response.json());
}

/** What each execution's providers report: the combination's usage vocabulary. */
const declared = (componentRole: string, provider: string, unit: string, measures: string[]) =>
  measures.map((measure) => ({ componentRole, provider, measure, unit }));

const realtimeUsage = [
  ...declared("speech_to_speech", "openai", "token", [
    "uncached_input_text",
    "cached_input_text",
    "uncached_input_audio",
    "cached_input_audio",
    "output_text",
    "output_audio",
  ]),
  ...declared("speech_to_text", "openai", "token", ["input_audio", "input_text", "output_text"]),
];

const cascadeUsage = [
  // Cascade declares every provider it can run on, not only today's.
  ...declared("speech_to_text", "soniox", "audio_millisecond", ["input_audio"]),
  ...declared("speech_to_text", "gradium", "audio_millisecond", ["input_audio"]),
  ...declared("language_model", "cerebras", "token", ["input_text", "output_text"]),
  ...declared("language_model", "openai", "token", ["input_text", "output_text"]),
  ...declared("text_to_speech", "soniox", "character", ["input_text"]),
  ...declared("text_to_speech", "soniox", "audio_millisecond", ["output_audio"]),
  ...declared("text_to_speech", "gradium", "character", ["input_text"]),
  ...declared("text_to_speech", "gradium", "audio_millisecond", ["output_audio"]),
];

/**
 * The result warnings Realtime attaches (plan decision 11): speech after Ending closed input, a
 * repeated speech start, and events its side connection may have missed. Cascade attaches none.
 */
const realtimeWarnings = [
  "final_input_may_be_incomplete",
  "ambiguous_final_activity",
  "provider_observation_gap",
];

it("discovers delivered Original, Goodbye and Questions on Realtime and on Cascade without native acquisition", async () => {
  expect(await discover()).toEqual({
    selections: [
      {
        id: "original-interview-realtime",
        version: 1,
        name: "Original interview · Realtime",
        selection: {
          conversation: { id: "original-interview", version: 1 },
          execution: { id: "realtime", version: 1 },
        },
        connectionProfiles: ["realtime-v1"],
        inputContract: "original-interview-input/v1",
        usage: realtimeUsage,
        warnings: realtimeWarnings,
        availability: realtimeAvailability,
      },
      {
        id: "goodbye-interview-realtime",
        version: 1,
        name: "Dedicated Goodbye · Realtime",
        selection: {
          conversation: { id: "goodbye-interview", version: 1 },
          execution: { id: "realtime", version: 1 },
        },
        connectionProfiles: ["realtime-v1"],
        inputContract: "goodbye-interview-input/v1",
        usage: realtimeUsage,
        warnings: realtimeWarnings,
        availability: realtimeAvailability,
      },
      {
        id: "questions-interview-realtime",
        version: 1,
        name: "Questions · Realtime",
        selection: {
          conversation: { id: "questions-interview", version: 1 },
          execution: { id: "realtime", version: 1 },
        },
        connectionProfiles: ["realtime-v1"],
        inputContract: "questions-interview-input/v1",
        usage: realtimeUsage,
        warnings: realtimeWarnings,
        availability: realtimeAvailability,
      },
      {
        id: "original-interview-cascade",
        version: 1,
        name: "Original interview · Cascade",
        selection: {
          conversation: { id: "original-interview", version: 1 },
          execution: { id: "cascade", version: 1 },
        },
        connectionProfiles: ["cascade-media-v1"],
        inputContract: "original-interview-input/v1",
        usage: cascadeUsage,
        warnings: [],
        availability: cascadeAvailability,
      },
      {
        id: "goodbye-interview-cascade",
        version: 1,
        name: "Dedicated Goodbye · Cascade",
        selection: {
          conversation: { id: "goodbye-interview", version: 1 },
          execution: { id: "cascade", version: 1 },
        },
        connectionProfiles: ["cascade-media-v1"],
        inputContract: "goodbye-interview-input/v1",
        usage: cascadeUsage,
        warnings: [],
        availability: cascadeAvailability,
      },
      {
        id: "questions-interview-cascade",
        version: 1,
        name: "Questions · Cascade",
        selection: {
          conversation: { id: "questions-interview", version: 1 },
          execution: { id: "cascade", version: 1 },
        },
        connectionProfiles: ["cascade-media-v1"],
        inputContract: "questions-interview-input/v1",
        usage: cascadeUsage,
        warnings: [],
        availability: cascadeAvailability,
      },
    ],
  });
});

it("refuses invalid current catalog values rather than accepting JSON-shaped evidence", async () => {
  const catalog = await discover();
  const entry = catalog.selections[0];
  const [part] = entry?.availability.parts ?? [];
  const [provider] = part?.providers ?? [];

  if (entry === undefined || part === undefined || provider === undefined)
    throw new Error("missing_selection");

  /** The entry with its one part's providers replaced. */
  const withProviders = (providers: readonly unknown[]) => ({
    selections: [{ ...entry, availability: { parts: [{ ...part, providers }] } }],
  });

  for (const invalid of [
    {},
    { selections: 42 },
    { selections: [{ ...entry, name: 42 }] },
    {
      selections: [
        {
          ...entry,
          selection: { ...entry.selection, conversation: { id: entry.selection.conversation.id } },
        },
      ],
    },
    { selections: [{ ...entry, connectionProfiles: [42] }] },
    { selections: [{ ...entry, availability: undefined }] },
    { selections: [{ ...entry, availability: {} }] },
    { selections: [{ ...entry, availability: { parts: 42 } }] },
    { selections: [{ ...entry, availability: { ...entry.availability, extra: true } }] },
    { selections: [{ ...entry, availability: { parts: [part, part] } }] },
    { selections: [{ ...entry, availability: { parts: [{ ...part, part: "" }] } }] },
    { selections: [{ ...entry, availability: { parts: [{ ...part, extra: true }] } }] },
    withProviders([]),
    withProviders([provider, provider]),
    withProviders([{ ...provider, provider: "" }]),
    withProviders([{ ...provider, credential: "openai_api_key" }]),
    withProviders([{ ...provider, held: "yes" }]),
    withProviders([{ provider: provider.provider, credential: provider.credential }]),
    withProviders([{ ...provider, value: "sk-test" }]),
    { selections: [{ ...entry, extra: true }] },
    { selections: [{ ...entry, usage: undefined }] },
    { selections: [{ ...entry, warnings: undefined }] },
    { selections: [{ ...entry, warnings: ["Events may be missing"] }] },
    { selections: [{ ...entry, warnings: [42] }] },
    { selections: [{ ...entry, usage: [{ ...entry.usage[0], unit: "second" }] }] },
    { selections: [{ ...entry, usage: [{ ...entry.usage[0], provider: " " }] }] },
    { selections: [{ ...entry, usage: [{ ...entry.usage[0], model: "gpt-realtime" }] }] },
    Object.create(catalog),
    { selections: [Object.create(entry)] },
  ])
    expect(() => decodeConversationCatalog(invalid)).toThrow();
});

// Each listed combination starts as Runtime starts it: its selection resolves to a valid
// definition with every state covered, each declared connection profile has a setup, its usage
// declarations are complete, each one once, and are what Runtime publishes, and its input check
// accepts its format's sample and refuses every other format's.
// Whether each combination can start follows Runtime's credentials: each provider needs the
// credential it declares, a part needs one provider's, and stand-ins need none. The catalog
// names each key Runtime holds, never its value.
it.each([
  [{}, ["model"], ["speechInput", "languageModel", "speechOutput"]],
  [{ OPENAI_API_KEY: "sk-test" }, [], ["speechInput", "speechOutput"]],
  [{ OPENAI_API_KEY: "sk-test", GRADIUM_API_KEY: "gradium-test" }, [], []],
  [{ GRADIUM_API_KEY: "gradium-test", CEREBRAS_API_KEY: "cerebras-test" }, ["model"], []],
  [{ OPENAI_API_KEY: "sk-test", SONIOX_API_KEY: "soniox-test" }, [], []],
  [{ OPENAI_API_KEY: "", SONIOX_API_KEY: "soniox-test" }, ["model"], ["languageModel"]],
  [{ SONIOX_API_KEY: "soniox-test", CEREBRAS_API_KEY: "cerebras-test" }, ["model"], []],
  [allCredentials, [], []],
])(
  "reports which combinations can start with credentials %j",
  async (env, realtimeUnserved, cascadeUnserved) => {
    const catalog = await discover(env);
    const held = Object.entries(env).flatMap(([name, value]) => (value === "" ? [] : [name]));
    const realtime = availabilityOf(realtimeParts, held);
    const cascade = availabilityOf(cascadeParts, held);
    expect(catalog.selections.map(({ id, availability }) => [id, availability])).toEqual([
      ["original-interview-realtime", realtime],
      ["goodbye-interview-realtime", realtime],
      ["questions-interview-realtime", realtime],
      ["original-interview-cascade", cascade],
      ["goodbye-interview-cascade", cascade],
      ["questions-interview-cascade", cascade],
    ]);

    const unserved = (execution: string) =>
      catalog.selections
        .filter(({ selection }) => selection.execution.id === execution)
        .map(({ availability }) =>
          availability.parts
            .filter(({ providers }) => !providers.some(({ held: isHeld }) => isHeld))
            .map(({ part }) => part),
        );

    expect(unserved("realtime")).toEqual([realtimeUnserved, realtimeUnserved, realtimeUnserved]);
    expect(unserved("cascade")).toEqual([cascadeUnserved, cascadeUnserved, cascadeUnserved]);
    expect(JSON.stringify(catalog)).not.toMatch(/sk-test|soniox-test|gradium-test|cerebras-test/);
  },
);

it("reports every combination on stand-ins as able to start without credentials", () => {
  const onStandIns = [{ ...hostedRealtime, standIns: true }, hostedCascade({ standIns: true })];

  const runtime = declareRuntime({
    "original-interview": onStandIns,
    "goodbye-interview": onStandIns,
    "questions-interview": onStandIns,
  });

  expect(selectionCatalog(runtime, {}).selections.map(({ availability }) => availability)).toEqual(
    Array.from({ length: 6 }, () => ({ parts: [] })),
  );
});

/** The Runtime worker's catalog entries, as it lists them. */
const entries = decodeConversationCatalog(
  await (
    await runtimeWorkerTestHarness.fetch(
      new Request("https://runtime.test/_runtime/conversation-selections"),
      {},
    )
  ).json(),
).selections;

it.each(entries)(
  "lists catalog entry $id with its interview's records, each warning and usage entry once",
  ({ selection, usage, warnings }) => {
    // Its interview is one whose records Lab and the voice suite read.
    expect(conversationModules.map(({ identity }) => identity)).toContainEqual(
      selection.conversation,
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
    agentInput?: InterviewExecution["agentInput"] | undefined;
    executionSettings?: object;
    extra?: boolean;
  }>,
  env: RuntimeCredentials = allCredentials,
) {
  const native = vi.fn(() => {
    throw new Error("unexpected_native_acquisition");
  });

  vi.stubGlobal("fetch", native);

  const response = await runtimeWorkerTestHarness.fetch(
    new Request(`https://runtime.test${conversationInputCheckPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );

  expect(native).not.toHaveBeenCalled();
  const text = await response.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);

  return { status: response.status, body: parsed };
}

it.each(entries)(
  "checks catalog entry $id's input as Runtime does at start",
  async ({ selection, inputContract }) => {
    expect(
      await checkInput({
        selection,
        agentInput: conversationInputSamples[inputContract],
        ...startSettings(selection),
      }),
    ).toEqual({ status: 204, body: null });

    for (const [format, other] of Object.entries(conversationInputSamples))
      if (format !== inputContract)
        expect(
          await checkInput({ selection, agentInput: other, ...startSettings(selection) }),
        ).toEqual({
          status: 400,
          body: { error: "invalid_conversation_input" },
        });
  },
);

// Each execution takes only its own settings: Lab's Realtime settings, or Cascade's.
const labRealtimeSettings = {
  model: "gpt-realtime-2",
  voice: "cedar",
  speed: 1.25,
  inputNoiseReduction: "off",
  semanticVadEagerness: "high",
  maxOutputTokens: "inf",
  truncation: "disabled",
};

const cascadeSettings = {
  speechInput: { provider: "soniox", endpointSensitivity: -0.5, maxEndpointDelayMs: 2_500 },
  languageModel: { provider: "openai" },
  speechOutput: { provider: "soniox", voice: "Nina" },
};

it.each(entries)(
  "checks the Start's execution settings for catalog entry $id as its execution does at start",
  async ({ selection, inputContract }) => {
    const agentInput = conversationInputSamples[inputContract];
    const accepted = { status: 204, body: null };
    const refused = { status: 400, body: { error: "invalid_execution_settings" } };
    const cascade = selection.execution.id === "cascade";
    expect(
      await checkInput({ selection, agentInput, executionSettings: labRealtimeSettings }),
    ).toEqual(cascade ? refused : accepted);
    expect(await checkInput({ selection, agentInput, executionSettings: cascadeSettings })).toEqual(
      cascade ? accepted : refused,
    );

    for (const executionSettings of [
      { ...labRealtimeSettings, speed: 2 },
      { ...labRealtimeSettings, extra: true },
      { ...cascadeSettings, speechInput: { provider: "soniox", maxEndpointDelayMs: 3_500 } },
      { ...cascadeSettings, extra: true },
      // A Cascade Start names a provider for each part: Runtime chooses none.
      { ...cascadeSettings, speechInput: { endpointSensitivity: -0.5 } },
      { ...cascadeSettings, languageModel: {} },
      { speechInput: cascadeSettings.speechInput, speechOutput: cascadeSettings.speechOutput },
      {},
    ])
      expect(await checkInput({ selection, agentInput, executionSettings })).toEqual(refused);
    // Without settings Cascade is refused before its credentials are checked; Realtime is not.
    expect(await checkInput({ selection, agentInput }, {})).toEqual(
      cascade ? refused : { status: 400, body: { error: "missing_credentials:OPENAI_API_KEY" } },
    );
  },
);

const realtimeEntries = entries.filter(({ selection }) => selection.execution.id === "realtime");
const cascadeEntries = entries.filter(({ selection }) => selection.execution.id === "cascade");

it.each(realtimeEntries)(
  "refuses catalog entry $id when Runtime lacks OpenAI's key, as at start",
  async ({ selection, inputContract }) => {
    const agentInput = conversationInputSamples[inputContract];
    const refusal = { status: 400, body: { error: "missing_credentials:OPENAI_API_KEY" } };
    expect(
      await checkInput({ selection, agentInput }, { ...allCredentials, OPENAI_API_KEY: "" }),
    ).toEqual(refusal);
    expect(await checkInput({ selection, agentInput }, {})).toEqual(refusal);
  },
);

/** A Cascade check's credentials, the providers it names and the keys it lacks, if any. */
type CascadeCredentialCase = Readonly<{
  env: RuntimeCredentials;
  providers: readonly [string, string, string];
  missing: string | null;
}>;

const onlyGradiumAndOpenAi = { GRADIUM_API_KEY: "gradium-test", OPENAI_API_KEY: "sk-test" };

const cascadeCredentialCases: readonly CascadeCredentialCase[] = [
  { env: onlyGradiumAndOpenAi, providers: ["gradium", "openai", "gradium"], missing: null },
  {
    env: onlyGradiumAndOpenAi,
    providers: ["soniox", "cerebras", "soniox"],
    missing: "SONIOX_API_KEY,CEREBRAS_API_KEY",
  },
  {
    env: onlyGradiumAndOpenAi,
    providers: ["gradium", "cerebras", "gradium"],
    missing: "CEREBRAS_API_KEY",
  },
  {
    env: { ...allCredentials, SONIOX_API_KEY: "" },
    providers: ["soniox", "openai", "gradium"],
    missing: "SONIOX_API_KEY",
  },
  {
    env: {},
    providers: ["gradium", "openai", "soniox"],
    missing: "GRADIUM_API_KEY,OPENAI_API_KEY,SONIOX_API_KEY",
  },
];

it.each(
  cascadeEntries.flatMap(({ id, selection, inputContract }) =>
    cascadeCredentialCases.map((check) => ({ id, selection, inputContract, ...check })),
  ),
)(
  "checks catalog entry $id for the keys of the providers $providers alone, with $env",
  async ({ selection, inputContract, env, providers, missing }) => {
    expect(
      await checkInput(
        {
          selection,
          agentInput: conversationInputSamples[inputContract],
          executionSettings: cascadeProviders(...providers),
        },
        env,
      ),
    ).toEqual(
      missing === null
        ? { status: 204, body: null }
        : { status: 400, body: { error: `missing_credentials:${missing}` } },
    );
  },
);

it("refuses an unknown selection and a malformed check", async () => {
  const agentInput = conversationInputSamples["original-interview-input/v1"];

  for (const selection of [
    {
      conversation: { id: "unknown-interview", version: 1 },
      execution: { id: "realtime", version: 1 },
    },
    {
      conversation: { id: "original-interview", version: 2 },
      execution: { id: "realtime", version: 1 },
    },
    {
      conversation: { id: "original-interview", version: 1 },
      execution: { id: "cascade", version: 2 },
    },
  ])
    expect(await checkInput({ selection, agentInput })).toEqual({
      status: 400,
      body: { error: "conversation_selection_unavailable" },
    });

  for (const body of [
    { agentInput },
    { selection: originalRealtimeSelection },
    { selection: { conversation: { id: "original-interview" } }, agentInput },
    { selection: originalRealtimeSelection, agentInput, extra: true },
  ])
    expect(await checkInput(body)).toEqual({
      status: 400,
      body: { error: "invalid_conversation_input_check" },
    });
});
