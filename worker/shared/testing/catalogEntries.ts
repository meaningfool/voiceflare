// Runtime's catalog entries as the full Runtime lists them (`/_runtime/conversation-selections`),
// written out: each execution's parts, its providers' settings, recommended settings and
// languages, and the settings whole. `worker/runtimeSelections.test.ts` proves Runtime lists
// exactly these; the Lab page's tests answer the page's catalog read with them.
import type { ConversationCatalog } from "../contracts/conversationSelection.ts";

type CatalogEntry = ConversationCatalog["selections"][number];

/** What each execution's providers report: the combination's usage vocabulary. */
const declared = (componentRole: string, provider: string, measures: string[]) =>
  measures.map((measure) => ({ componentRole, provider, measure, unit: "token" as const }));

const realtimeUsage = [
  ...declared("speech_to_speech", "openai", [
    "uncached_input_text",
    "cached_input_text",
    "uncached_input_audio",
    "cached_input_audio",
    "output_text",
    "output_audio",
  ]),
  ...declared("speech_to_text", "openai", ["input_audio", "input_text", "output_text"]),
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

/** What Gemini Live reports: Google's tokens of each model turn, the turn's context included. */
const geminiLiveUsage = declared("speech_to_speech", "google", [
  "context_input_text",
  "context_input_audio",
  "output_text",
  "output_audio",
  "thoughts",
]);

/**
 * Realtime's settings as the catalog publishes them: a strict JSON Schema, every setting required
 * and no other field allowed, as Realtime decodes a Start's.
 */
const realtimeSettingsSchema = {
  type: "object",
  properties: {
    model: { type: "string", enum: ["gpt-realtime-2", "gpt-realtime-2.1"] },
    reasoningEffort: {
      type: "string",
      enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
    },
    voice: {
      type: "string",
      enum: [
        "alloy",
        "ash",
        "ballad",
        "coral",
        "echo",
        "sage",
        "shimmer",
        "verse",
        "marin",
        "cedar",
      ],
    },
    speed: { type: "number", minimum: 0.25, maximum: 1.5 },
    inputNoiseReduction: { type: "string", enum: ["off", "near_field", "far_field"] },
    semanticVadEagerness: { type: "string", enum: ["low", "medium", "high"] },
    maxOutputTokens: {
      anyOf: [
        { type: "integer", minimum: 1, maximum: 4096 },
        { type: "string", enum: ["inf"] },
      ],
    },
    truncation: { type: "string", enum: ["auto", "disabled"] },
  },
  required: [
    "model",
    "reasoningEffort",
    "voice",
    "speed",
    "inputNoiseReduction",
    "semanticVadEagerness",
    "maxOutputTokens",
    "truncation",
  ],
  additionalProperties: false,
};

/** The settings Realtime recommends to start from, low reasoning among them. */
const realtimeRecommended = {
  model: "gpt-realtime-2.1",
  reasoningEffort: "low",
  voice: "marin",
  speed: 1,
  inputNoiseReduction: "far_field",
  semanticVadEagerness: "low",
  maxOutputTokens: 700,
  truncation: "auto",
};

/** Gemini Live's settings as the catalog publishes them: its one model, required like the rest. */
const geminiLiveSettingsSchema = {
  type: "object",
  properties: {
    model: { type: "string", enum: ["gemini-4-live"] },
    voice: {
      type: "string",
      enum: ["Aoede", "Charon", "Fenrir", "Kore", "Leda", "Orus", "Puck", "Zephyr"],
    },
    endOfSpeechSensitivity: {
      type: "string",
      enum: ["END_SENSITIVITY_LOW", "END_SENSITIVITY_HIGH"],
    },
    silenceDurationMs: { type: "integer", minimum: 300, maximum: 5000 },
  },
  required: ["model", "voice", "endOfSpeechSensitivity", "silenceDurationMs"],
  additionalProperties: false,
};

/** The settings Gemini Live recommends: Kore, low sensitivity and 2 s of silence. */
const geminiLiveRecommended = {
  model: "gemini-4-live",
  voice: "Kore",
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
  silenceDurationMs: 2_000,
};

/** The languages both executions support: English and French. */
const englishAndFrench = { supported: ["en", "fr"] };

/** Whether Runtime holds the provider's credential, and whether it runs on stand-ins. */
export type EntryState = Readonly<{ held: boolean; standIns?: boolean }>;

/** An execution's entry, with its one part, the model, on its one provider. */
function entry(
  execution: Readonly<{ id: string; name: string; profile: string }>,
  provider: Readonly<{ provider: string; credential: string }>,
  settings: CatalogEntry["executionSettings"],
  declarations: Readonly<{ usage: CatalogEntry["usage"]; warnings: CatalogEntry["warnings"] }>,
  { held, standIns = false }: EntryState,
): CatalogEntry {
  return {
    id: `provider-led-${execution.id}`,
    version: 1,
    name: `Provider-led · ${execution.name}`,
    selection: {
      conversation: { id: "provider-led", version: 1 },
      execution: { id: execution.id, version: 1 },
    },
    connectionProfiles: [execution.profile],
    inputContract: "provider-led-input/v1",
    usage: declarations.usage,
    warnings: declarations.warnings,
    parts: [
      {
        part: "model",
        providers: [
          {
            ...provider,
            held,
            settingsSchema: settings.schema,
            recommended: settings.recommended,
            languages: englishAndFrench,
          },
        ],
      },
    ],
    standIns,
    executionSettings: settings,
  };
}

/** Provider-led on Realtime, as the catalog lists it. */
export function realtimeEntry(state: EntryState): CatalogEntry {
  return entry(
    { id: "realtime", name: "Realtime", profile: "realtime-v1" },
    { provider: "openai", credential: "OPENAI_API_KEY" },
    { schema: realtimeSettingsSchema, recommended: realtimeRecommended },
    { usage: realtimeUsage, warnings: realtimeWarnings },
    state,
  );
}

/** Provider-led on Gemini Live, as the catalog lists it. */
export function geminiLiveEntry(state: EntryState): CatalogEntry {
  return entry(
    { id: "gemini-live", name: "Gemini Live", profile: "ws-media-v1" },
    { provider: "google", credential: "GEMINI_API_KEY" },
    { schema: geminiLiveSettingsSchema, recommended: geminiLiveRecommended },
    { usage: geminiLiveUsage, warnings: ["final_input_may_be_incomplete"] },
    state,
  );
}
