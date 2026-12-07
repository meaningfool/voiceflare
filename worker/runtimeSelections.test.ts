import { Effect } from "effect";
import { expect, it } from "vitest";
import { fullRuntime } from "./runtime.local.ts";
import { localRuntimeReads, runtimeOperations, type RuntimeOperations } from "./runtimeWorker.ts";
import { overTheBridge } from "./runtime/testing/rpcBridge.ts";
import { answer, runtimeStub, type Answer } from "./runtime/testing/runtimeStub.ts";
import {
  conversationInputSamples,
  withoutFarewell,
} from "./runtime-core/designs/api/inputSamples.testing.ts";
import { declareRuntime } from "./runtime-core/host/declaration.ts";
import { hostedRealtimeOn } from "./runtime-core/host/realtimeHost.ts";
import { selectionCatalog } from "./runtime-core/host/selections.ts";
import { conversationModules } from "./shared/contracts/conversationRecords.ts";
import { providerLedRealtimeSelection } from "./shared/contracts/conversationSelection.ts";
import type { RuntimeRefused } from "./shared/contracts/runtime.ts";
import type { InterviewExecution } from "./shared/contracts/runtimeStart.ts";

/**
 * The Runtime worker's catalog, served before any Run: the combinations it lists with their
 * ids, whether each can start, and its check of a selection's input and settings, which
 * answers as Start decides. Each is Runtime's method, called over RPC as Lab's typed stub calls
 * it, and answered at once: Runtime reaches no provider and no other I/O for it.
 */

/** Runtime's credentials in its environment, as the tests set them. */
type RuntimeCredentials = Readonly<{ OPENAI_API_KEY?: string }>;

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

/** Runtime's own operations with these credentials, as Lab's typed stub reaches them over RPC. */
function runtimeWith(env: RuntimeCredentials) {
  const operations = runtimeOperations(fullRuntime, Effect.succeed(env));

  return runtimeStub<RuntimeOperations>({
    listConversationSelections: () => overTheBridge(operations.listConversationSelections()),
    checkConversationInput: (check: Parameters<RuntimeOperations["checkConversationInput"]>[0]) =>
      overTheBridge(operations.checkConversationInput(check)),
    checkHealth: () => overTheBridge(operations.checkHealth()),
  });
}

// Runtime's credentials when it has every one a registered provider declares.
const allCredentials = { OPENAI_API_KEY: "sk-test" };

/** Each execution's parts, with each registered provider and the credential it declares. */
type DeclaredParts = readonly (readonly [
  part: string,
  providers: readonly (readonly [provider: string, credential: string])[],
])[];

const realtimeParts: DeclaredParts = [["model", [["openai", "OPENAI_API_KEY"]]]];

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

/** Runtime's catalog over RPC, which Runtime answers at once, as its own operation lists it. */
async function discover(env: RuntimeCredentials = allCredentials) {
  const catalog = await Effect.runPromise(runtimeWith(env).listConversationSelections());

  expect({ value: catalog }).toEqual(
    atOnce(runtimeOperations(fullRuntime, Effect.succeed(env)).listConversationSelections()),
  );

  return catalog;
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

/**
 * The result warnings Realtime attaches (plan decision 11): speech after Ending closed input, a
 * repeated speech start, and events its side connection may have missed.
 */
const realtimeWarnings = [
  "final_input_may_be_incomplete",
  "ambiguous_final_activity",
  "provider_observation_gap",
];

it("discovers the one provider-led combination on Realtime without native acquisition", async () => {
  expect(await discover()).toEqual({
    selections: [
      {
        id: "provider-led-realtime",
        version: 1,
        name: "Provider-led · Realtime",
        selection: {
          conversation: { id: "provider-led", version: 1 },
          execution: { id: "realtime", version: 1 },
        },
        connectionProfiles: ["realtime-v1"],
        inputContract: "provider-led-input/v1",
        usage: realtimeUsage,
        warnings: realtimeWarnings,
        availability: realtimeAvailability,
      },
    ],
  });
});

// Each listed combination starts as Runtime starts it: its selection resolves to a valid
// definition with every state covered, each declared connection profile has a setup, its usage
// declarations are complete, each one once, and are what Runtime publishes, and its input check
// accepts its format's sample and refuses every other format's.
// Whether each combination can start follows Runtime's credentials: each provider needs the
// credential it declares, a part needs one provider's, and the Realtime stand-in needs none. The
// catalog names each key Runtime holds, never its value.
it.each([
  [{}, ["model"]],
  [{ OPENAI_API_KEY: "" }, ["model"]],
  [allCredentials, []],
])("reports which combinations can start with credentials %j", async (env, unservedParts) => {
  const catalog = await discover(env);
  const held = Object.entries(env).flatMap(([name, value]) => (value === "" ? [] : [name]));
  const realtime = availabilityOf(realtimeParts, held);
  expect(catalog.selections.map(({ id, availability }) => [id, availability])).toEqual([
    ["provider-led-realtime", realtime],
  ]);

  const unserved = catalog.selections.map(({ availability }) =>
    availability.parts
      .filter(({ providers }) => !providers.some(({ held: isHeld }) => isHeld))
      .map(({ part }) => part),
  );

  expect(unserved).toEqual([unservedParts]);
  expect(JSON.stringify(catalog)).not.toMatch(/sk-test/);
});

it("reports every combination on the Realtime stand-in as able to start without credentials", () => {
  const onStandIn = [hostedRealtimeOn({ standIn: true })];

  const runtime = declareRuntime({ "provider-led": onStandIn });

  expect(selectionCatalog(runtime, {}).selections.map(({ availability }) => availability)).toEqual([
    { parts: [] },
  ]);
});

/** The Runtime worker's catalog entries, as it lists them. */
const { selections: entries } = await Effect.runPromise(
  runtimeWith({}).listConversationSelections(),
);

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
  return answer(runtimeWith(env).checkConversationInput(body));
}

it("checks a selection's input at once, accepted or refused, with no I/O", () => {
  const check = { selection: providerLedRealtimeSelection, agentInput: withoutFarewell };

  expect([
    atOnce(
      runtimeOperations(fullRuntime, Effect.succeed(allCredentials)).checkConversationInput(check),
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
    expect(
      await checkInput({
        selection,
        agentInput: conversationInputSamples[inputContract],
      }),
    ).toEqual({ value: null });

    const otherFormats = Object.entries(conversationInputSamples).filter(
      ([format]) => format !== inputContract,
    );

    for (const [, other] of otherFormats)
      expect(await checkInput({ selection, agentInput: other })).toEqual({
        refused: { status: 400, error: "invalid_conversation_input" },
      });

    // An excess property is refused.
    expect(
      await checkInput({ selection, agentInput: { ...withoutFarewell, extra: true } }),
    ).toEqual({ refused: { status: 400, error: "invalid_conversation_input" } });
  },
);

// Realtime takes only its own settings, as Lab sends them.
const labRealtimeSettings = {
  model: "gpt-realtime-2",
  voice: "cedar",
  speed: 1.25,
  inputNoiseReduction: "off",
  semanticVadEagerness: "high",
  maxOutputTokens: "inf",
  truncation: "disabled",
};

it.each(entries)(
  "checks the Start's execution settings for catalog entry $id as its execution does at start",
  async ({ selection, inputContract }) => {
    const agentInput = conversationInputSamples[inputContract];
    const accepted = { value: null };
    const refused = { refused: { status: 400, error: "invalid_execution_settings" } };
    expect(
      await checkInput({ selection, agentInput, executionSettings: labRealtimeSettings }),
    ).toEqual(accepted);

    for (const executionSettings of [
      { ...labRealtimeSettings, speed: 2 },
      { ...labRealtimeSettings, extra: true },
    ])
      expect(await checkInput({ selection, agentInput, executionSettings })).toEqual(refused);
    expect(await checkInput({ selection, agentInput }, {})).toEqual({
      refused: { status: 400, error: "missing_credentials:OPENAI_API_KEY" },
    });
  },
);

it.each(entries)(
  "refuses catalog entry $id when Runtime lacks OpenAI's key, as at start",
  async ({ selection, inputContract }) => {
    const agentInput = conversationInputSamples[inputContract];
    const refusal = { refused: { status: 400, error: "missing_credentials:OPENAI_API_KEY" } };
    expect(
      await checkInput({ selection, agentInput }, { ...allCredentials, OPENAI_API_KEY: "" }),
    ).toEqual(refusal);
    expect(await checkInput({ selection, agentInput }, {})).toEqual(refusal);
  },
);

it("refuses a selection Runtime does not list, and a malformed check", async () => {
  const agentInput = withoutFarewell;

  for (const selection of [
    {
      conversation: { id: "unknown-interview", version: 1 },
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
    expect(await checkInput({ selection, agentInput })).toEqual({
      refused: { status: 400, error: "conversation_selection_unavailable" },
    });

  for (const body of [
    { agentInput },
    { selection: providerLedRealtimeSelection },
    { selection: { conversation: { id: "provider-led" } }, agentInput },
    { selection: providerLedRealtimeSelection, agentInput, extra: true },
  ])
    expect(await checkInput(body)).toEqual({
      refused: { status: 400, error: "invalid_conversation_input_check" },
    });
});

it("returns 404 on unknown local Runtime routes at once, with no I/O and no Run controller reached", async () => {
  const localReads = localRuntimeReads(
    () => {
      throw new Error("no Run controller is reached");
    },
    () => Effect.die(new Error("no Run controller is reached")),
  );

  // `runSync` throws for an Effect that awaits anything: the route answers with no I/O.
  const response = Effect.runSync(
    localReads(new Request("https://runtime.test/_runtime/unknown-route")),
  );

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not_found" });
});
