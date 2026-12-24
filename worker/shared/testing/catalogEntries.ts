// Runtime's catalog entries as the full Runtime lists them (`listConversationSelections`),
// written out: each combination's parts, its providers' settings, recommended settings and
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

/** The languages every execution's providers support: English and French. */
const englishAndFrench = { supported: ["en", "fr"] };

/** Whether Runtime holds the provider's credential. */
export type EntryState = Readonly<{ held: boolean }>;

/** An execution's entry, with its one part, the model, on its one provider. */
function entry(
  execution: Readonly<{ id: string; name: string; profile: string }>,
  provider: Readonly<{ provider: string; credential: string }>,
  settings: CatalogEntry["executionSettings"],
  declarations: Readonly<{ usage: CatalogEntry["usage"]; warnings: CatalogEntry["warnings"] }>,
  { held }: EntryState,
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

/** Each provider's input and output tokens, as a Cascade model reports them. */
const modelTokens = (componentRole: string, providers: readonly string[]) =>
  providers.flatMap((provider) => [
    { componentRole, provider, measure: "input_text", unit: "token" as const },
    { componentRole, provider, measure: "output_text", unit: "token" as const },
  ]);

/**
 * What Cascade reports, on each part's providers: the participant's audio each recognition stream
 * was sent, each reply's tokens, each observation's when its conversation observes, and the text
 * and audio of each output's speech.
 */
const cascadeUsageOf = (observes: boolean): CatalogEntry["usage"] => [
  ...["soniox", "gradium"].map((provider) => ({
    componentRole: "speech_to_text",
    provider,
    measure: "input_audio",
    unit: "audio_millisecond" as const,
  })),
  ...modelTokens("language_model", ["cerebras", "openai"]),
  ...(observes ? modelTokens("decision_model", ["cerebras", "openai", "typesafe"]) : []),
  ...["soniox", "gradium"].flatMap((provider) => [
    {
      componentRole: "text_to_speech",
      provider,
      measure: "input_text",
      unit: "character" as const,
    },
    {
      componentRole: "text_to_speech",
      provider,
      measure: "output_audio",
      unit: "audio_millisecond" as const,
    },
  ]),
];

/** Soniox's speech-to-text settings: its models and its turn detection, every one required. */
const sonioxSpeechInputSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["soniox"] },
    model: { type: "string", enum: ["stt-rt-v5", "stt-rt-v6"] },
    endpointSensitivity: { type: "number", minimum: -1, maximum: 1 },
    maxEndpointDelayMs: { type: "integer", minimum: 500, maximum: 3000 },
    endpointLatencyAdjustmentLevel: { type: "integer", minimum: 0, maximum: 3 },
  },
  required: [
    "provider",
    "model",
    "endpointSensitivity",
    "maxEndpointDelayMs",
    "endpointLatencyAdjustmentLevel",
  ],
  additionalProperties: false,
};

/** Cerebras's settings: its one model and the reasoning efforts it takes. */
const cerebrasSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["cerebras"] },
    model: { type: "string", enum: ["qwen-3.8-27b"] },
    reasoningEffort: { type: "string", enum: ["none", "low", "medium", "high"] },
  },
  required: ["provider", "model", "reasoningEffort"],
  additionalProperties: false,
};

/** The voices of Soniox's `tts-rt-v2`, as its catalog listed them on 2026-11-04. */
const sonioxVoices = [
  "Daniel",
  "Nina",
  "Emma",
  "Adrian",
  "Grace",
  "Owen",
  "Mina",
  "Kenji",
  "Rafael",
  "Mateo",
  "Lucia",
  "Oliver",
  "Arthur",
  "Isla",
  "Victoria",
  "Cooper",
  "Mason",
  "Ruby",
  "Arjun",
  "Rohan",
  "Priya",
  "Bryce",
  "Trevor",
  "Evan",
  "Nathan",
  "Karan",
  "Wesley",
  "Curtis",
  "Miles",
  "Preston",
  "Walter",
  "Russell",
  "Tunde",
  "Nigel",
  "Shane",
  "Silas",
  "Reid",
  "Emilio",
  "Alistair",
  "Dominic",
  "Emerson",
  "Harlan",
  "Bennett",
  "Elliot",
  "Sebastian",
  "Haruto",
  "Freddie",
  "Logan",
  "Poppy",
  "Harper",
  "Cordelia",
  "Reese",
  "Hazel",
  "Juliet",
  "Piper",
  "Reyna",
  "Kayla",
  "Sloane",
  "Iris",
  "Freya",
  "Brooke",
  "Bonnie",
  "Imogen",
  "Arabella",
  "Colleen",
  "Margo",
  "Nora",
  "Bianca",
  "Sari",
  "Kabir",
  "Kavya",
  "Aarav",
  "Dev",
  "Nikhil",
  "Ashok",
  "Ishita",
  "Aman",
  "Shalini",
  "Manav",
  "Nisha",
  "Karthik",
  "Meena",
  "Vani",
  "Surya",
  "Deepa",
  "Sundar",
  "Gurpreet",
  "Madhura",
  "Venkat",
  "Rajan",
  "Lekha",
  "Sneha",
  "Bhavana",
  "Mohan",
  "Divya",
  "Camila",
  "Santiago",
  "Damian",
  "Facundo",
  "Valentina",
  "Alonso",
  "Renata",
  "Mariana",
  "Lorenzo",
  "Emiliano",
  "Paulina",
  "Alvaro",
  "Rodrigo",
  "Guillermo",
  "Marta",
  "Sergio",
  "Hector",
  "Javier",
  "Carmen",
  "Thiago",
  "Juliana",
  "Larissa",
  "Vinicius",
  "Bruna",
  "Leandro",
  "Diogo",
  "Rui",
  "Nuno",
  "Bernardo",
  "Matilde",
  "Duarte",
  "Julien",
  "Genevieve",
  "Olivier",
  "Antoine",
  "Elodie",
  "Camille",
  "Manon",
  "Mathieu",
  "Celine",
  "Baptiste",
  "Noemie",
  "Jonas",
  "Konrad",
  "Matthias",
  "Florian",
  "Annika",
  "Tobias",
  "Lena",
  "Reinhard",
  "Stefan",
  "Marlene",
  "Marco",
  "Giulia",
  "Riccardo",
  "Valeria",
  "Massimo",
  "Alessandro",
  "Davide",
  "Giulio",
  "Taras",
  "Andrei",
  "Yana",
  "Bohdan",
  "Vadim",
  "Kirill",
  "Marek",
  "Szymon",
  "Faisal",
  "Layla",
  "Hind",
  "Rania",
  "Yousef",
  "Karim",
  "Wei",
  "Meilin",
  "Haoran",
  "Zihan",
  "Aoi",
  "Yuki",
  "Sota",
  "Riku",
  "Hikari",
  "Nanami",
  "Yuto",
  "Sakura",
  "Rina",
  "Jihoon",
  "Minjun",
  "Seojun",
  "Daeho",
  "Jiwoo",
  "Hyunwoo",
  "Junseo",
  "Aiman",
  "Nurul",
  "Linh",
  "Bayu",
  "Rizky",
  "Wahyu",
  "Gilang",
  "Maricel",
  "Budi",
  "Mai",
  "Huong",
];

/** Soniox's text-to-speech settings: its one model and its voices. */
const sonioxSpeechOutputSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["soniox"] },
    model: { type: "string", enum: ["tts-rt-v2"] },
    voice: { type: "string", enum: sonioxVoices },
  },
  required: ["provider", "model", "voice"],
  additionalProperties: false,
};

const sonioxSpeechInputRecommended = {
  provider: "soniox",
  model: "stt-rt-v6",
  endpointSensitivity: -0.3,
  maxEndpointDelayMs: 3_000,
  endpointLatencyAdjustmentLevel: 0,
};

const cerebrasRecommended = {
  provider: "cerebras",
  model: "qwen-3.8-27b",
  reasoningEffort: "none",
};

const sonioxSpeechOutputRecommended = { provider: "soniox", model: "tts-rt-v2", voice: "Adrian" };

/**
 * Gradium's speech-to-text settings: its one model, the delays it takes and the turn rule over
 * the probabilities it reports, every one required.
 */
const gradiumSpeechInputSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["gradium"] },
    model: { type: "string", enum: ["default"] },
    delayInFrames: { type: "number", enum: [7, 8, 10, 12, 14, 16, 20, 24, 36, 48] },
    turnHorizon: { type: "number", enum: [0.5, 1, 2, 3] },
    turnThreshold: { type: "number", minimum: 0, maximum: 1 },
    turnSteps: { type: "integer", minimum: 1, maximum: 10 },
  },
  required: ["provider", "model", "delayInFrames", "turnHorizon", "turnThreshold", "turnSteps"],
  additionalProperties: false,
};

const gradiumSpeechInputRecommended = {
  provider: "gradium",
  model: "default",
  delayInFrames: 10,
  turnHorizon: 2,
  turnThreshold: 0.5,
  turnSteps: 3,
};

/** OpenAI Responses' settings: its one model and the reasoning efforts it takes. */
const openaiSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["openai"] },
    model: { type: "string", enum: ["gpt-5.4-mini-2026-03-17"] },
    reasoningEffort: {
      type: "string",
      enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
    },
  },
  required: ["provider", "model", "reasoningEffort"],
  additionalProperties: false,
};

const openaiRecommended = {
  provider: "openai",
  model: "gpt-5.4-mini-2026-03-17",
  reasoningEffort: "none",
};

/** Gradium's text-to-speech settings: its one model and its two voices. */
const gradiumSpeechOutputSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["gradium"] },
    model: { type: "string", enum: ["default"] },
    voice: { type: "string", enum: ["Everly", "Manon"] },
  },
  required: ["provider", "model", "voice"],
  additionalProperties: false,
};

const gradiumSpeechOutputRecommended = { provider: "gradium", model: "default", voice: "Everly" };

/** A decision model's settings: its one model, and `none`, the one reasoning effort v1 takes. */
const decisionSchema = (provider: string, model: string) => ({
  type: "object",
  properties: {
    provider: { type: "string", enum: [provider] },
    model: { type: "string", enum: [model] },
    reasoningEffort: { type: "string", enum: ["none"] },
  },
  required: ["provider", "model", "reasoningEffort"],
  additionalProperties: false,
});

const cerebrasDecisionSchema = decisionSchema("cerebras", "qwen-3.8-27b");
const openaiDecisionSchema = decisionSchema("openai", "gpt-5.4-mini-2026-03-17");

const cerebrasDecisionRecommended = {
  provider: "cerebras",
  model: "qwen-3.8-27b",
  reasoningEffort: "none",
};

const openaiDecisionRecommended = {
  provider: "openai",
  model: "gpt-5.4-mini-2026-03-17",
  reasoningEffort: "none",
};

/** TypeSafe's Jev: its model and the probability from which an answer is true, no effort. */
const typesafeDecisionSchema = {
  type: "object",
  properties: {
    provider: { type: "string", enum: ["typesafe"] },
    model: { type: "string", enum: ["jev-latest"] },
    threshold: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["provider", "model", "threshold"],
  additionalProperties: false,
};

const typesafeDecisionRecommended = { provider: "typesafe", model: "jev-latest", threshold: 0.5 };

/** Gradium speaks English with Everly and French with Manon. */
const gradiumVoicesByLanguage = {
  supported: ["en", "fr"],
  voicesByLanguage: { en: ["Everly"], fr: ["Manon"] },
};

/** Whether Runtime holds Soniox's, Cerebras's, Gradium's, OpenAI's and TypeSafe's keys. */
export type CascadeEntryState = Readonly<{
  soniox: boolean;
  cerebras: boolean;
  gradium?: boolean;
  openai?: boolean;
  typesafe?: boolean;
}>;

/** Cascade's entry, for a conversation that observes or not. */
function cascadeEntryOf(
  conversation: Readonly<{ id: string; name: string; contract: string }>,
  observes: boolean,
  { soniox, cerebras, gradium = false, openai = false, typesafe = false }: CascadeEntryState,
): CatalogEntry {
  const decisionModel = {
    part: "decisionModel",
    providers: [
      {
        provider: "cerebras",
        credential: "CEREBRAS_API_KEY",
        held: cerebras,
        settingsSchema: cerebrasDecisionSchema,
        recommended: cerebrasDecisionRecommended,
      },
      {
        provider: "openai",
        credential: "OPENAI_API_KEY",
        held: openai,
        settingsSchema: openaiDecisionSchema,
        recommended: openaiDecisionRecommended,
      },
      {
        provider: "typesafe",
        credential: "TYPESAFE_API_KEY",
        held: typesafe,
        settingsSchema: typesafeDecisionSchema,
        recommended: typesafeDecisionRecommended,
      },
    ],
  };

  return {
    id: `${conversation.id}-cascade`,
    version: 1,
    name: `${conversation.name} · Cascade`,
    selection: {
      conversation: { id: conversation.id, version: 1 },
      execution: { id: "cascade", version: 1 },
    },
    connectionProfiles: ["ws-media-v1"],
    inputContract: conversation.contract,
    usage: cascadeUsageOf(observes),
    warnings: ["final_input_may_be_incomplete"],
    parts: [
      {
        part: "speechInput",
        providers: [
          {
            provider: "soniox",
            credential: "SONIOX_API_KEY",
            held: soniox,
            settingsSchema: sonioxSpeechInputSchema,
            recommended: sonioxSpeechInputRecommended,
            languages: englishAndFrench,
          },
          {
            provider: "gradium",
            credential: "GRADIUM_API_KEY",
            held: gradium,
            settingsSchema: gradiumSpeechInputSchema,
            recommended: gradiumSpeechInputRecommended,
            languages: englishAndFrench,
          },
        ],
      },
      {
        part: "languageModel",
        providers: [
          {
            provider: "cerebras",
            credential: "CEREBRAS_API_KEY",
            held: cerebras,
            settingsSchema: cerebrasSchema,
            recommended: cerebrasRecommended,
          },
          {
            provider: "openai",
            credential: "OPENAI_API_KEY",
            held: openai,
            settingsSchema: openaiSchema,
            recommended: openaiRecommended,
          },
        ],
      },
      ...(observes ? [decisionModel] : []),
      {
        part: "speechOutput",
        providers: [
          {
            provider: "soniox",
            credential: "SONIOX_API_KEY",
            held: soniox,
            settingsSchema: sonioxSpeechOutputSchema,
            recommended: sonioxSpeechOutputRecommended,
            languages: englishAndFrench,
          },
          {
            provider: "gradium",
            credential: "GRADIUM_API_KEY",
            held: gradium,
            settingsSchema: gradiumSpeechOutputSchema,
            recommended: gradiumSpeechOutputRecommended,
            languages: gradiumVoicesByLanguage,
          },
        ],
      },
    ],
    executionSettings: {
      schema: {
        type: "object",
        properties: {
          speechInput: { anyOf: [sonioxSpeechInputSchema, gradiumSpeechInputSchema] },
          languageModel: { anyOf: [cerebrasSchema, openaiSchema] },
          ...(observes
            ? {
                decisionModel: {
                  anyOf: [cerebrasDecisionSchema, openaiDecisionSchema, typesafeDecisionSchema],
                },
              }
            : {}),
          speechOutput: { anyOf: [sonioxSpeechOutputSchema, gradiumSpeechOutputSchema] },
        },
        required: [
          "speechInput",
          "languageModel",
          ...(observes ? ["decisionModel"] : []),
          "speechOutput",
        ],
        additionalProperties: false,
      },
      recommended: {
        speechInput: sonioxSpeechInputRecommended,
        languageModel: cerebrasRecommended,
        ...(observes ? { decisionModel: cerebrasDecisionRecommended } : {}),
        speechOutput: sonioxSpeechOutputRecommended,
      },
    },
  };
}

/**
 * Provider-led on Cascade, as the catalog lists it: three parts, each on one of two providers,
 * Soniox's and Cerebras's first.
 */
export function cascadeEntry(state: CascadeEntryState): CatalogEntry {
  return cascadeEntryOf(
    { id: "provider-led", name: "Provider-led", contract: "provider-led-input/v1" },
    false,
    state,
  );
}

/**
 * Ordered steps on Cascade, as the catalog lists it: four parts, the decision model fourth after
 * the model, on Cerebras, OpenAI or TypeSafe's Jev, Cerebras's first, and its tokens among the
 * usage.
 */
export function orderedStepsCascadeEntry(state: CascadeEntryState): CatalogEntry {
  return cascadeEntryOf(
    { id: "ordered-steps", name: "Ordered steps", contract: "ordered-steps-input/v1" },
    true,
    state,
  );
}
