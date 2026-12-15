import { realtimeReasoningEfforts, type RealtimeExecutionSettings } from "./settings.ts";
import { Option, Schema } from "effect";
import type { RealtimeUsageModels } from "./usage.ts";
import type { ObservedSession } from "./diagnostics.ts";

import { ownStruct } from "../../shared/structs.ts";

type ReasoningEffort = RealtimeExecutionSettings["reasoningEffort"];

type OutputModality = "audio" | "text";

type PreparedInstructions = Readonly<{
  kind: "literal";
  text: string;
}>;

type PreparedTool = Readonly<{
  type: "function";
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
}>;

type PreparedToolChoice =
  | "auto"
  | "none"
  | Readonly<{
      type: "function";
      name: string;
    }>;

type PreparedInputAudio = Readonly<{
  noiseReduction: Readonly<{
    type: string;
  }>;
  transcription: Readonly<{
    model: string;
    language: string;
  }>;
  turnDetection: Readonly<{
    type: string;
    eagerness?: string;
    threshold?: number;
    createResponse: boolean;
    interruptResponse: boolean;
  }>;
}>;

type PreparedOutputAudio = Readonly<{
  voice: string;
  speed: number;
}>;

export type PreparedModelSession = Readonly<{
  runId: string;
  model: string;
  instructions: PreparedInstructions;
  operationalInstructions: string;
  reasoning: Readonly<{
    effort: ReasoningEffort;
  }> | null;
  outputModalities: readonly OutputModality[];
  tools: readonly PreparedTool[];
  /** Null sends no tool choice, as a session without tools under the Gate's options does. */
  toolChoice: PreparedToolChoice | null;
  maxOutputTokens: number | "inf";
  truncation: "auto" | "disabled";
  inputAudio: PreparedInputAudio;
  outputAudio: PreparedOutputAudio;
  include: readonly string[];
  tracing: Readonly<Record<string, unknown>> | null;
}>;

export type ProviderRealtimeSession = Readonly<Record<string, unknown>>;

export type PreparedModelSessionSummary = Readonly<{
  model: string;
  voice: string;
  maxOutputTokens: number | "inf";
  reasoningEffort?: ReasoningEffort;
  inputNoiseReduction: Readonly<{ type: string }>;
  turnDetection: Readonly<{
    type: string;
    eagerness?: string;
    threshold?: number;
    createResponse: boolean;
    interruptResponse: boolean;
  }>;
}>;

type PreparedTurnDetectionSummary = PreparedModelSessionSummary["turnDetection"];

type MutablePreparedTurnDetectionSummary = {
  type: string;
  eagerness?: string;
  threshold?: number;
  createResponse: boolean;
  interruptResponse: boolean;
};

type MutablePreparedModelSessionSummary = {
  model: string;
  voice: string;
  maxOutputTokens: number | "inf";
  reasoningEffort?: ReasoningEffort;
  inputNoiseReduction: Readonly<{ type: string }>;
  turnDetection: PreparedTurnDetectionSummary;
};

/** The settings a session event or configuration reports, as the Runtime's records keep them. */
type ProviderRealtimeSessionSummary = ObservedSession;

/** The model that transcribes the participant: pinned, as no setting chooses it. */
const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

const nonBlank = Schema.NonEmptyString;

/** Realtime's prepared settings, read from own fields only, as their JSON gives them. */
const realtimeSessionSettingsSchema = ownStruct({
  model: nonBlank,
  reasoning: Schema.NullOr(ownStruct({ effort: Schema.Literals(realtimeReasoningEfforts) })),
  outputModalities: Schema.Array(Schema.Literals(["audio", "text"])),
  toolChoice: Schema.Union([
    Schema.Literals(["auto", "none"]),
    ownStruct({ type: Schema.Literal("function"), name: nonBlank }),
  ]),
  maxOutputTokens: Schema.Union([Schema.Int.check(Schema.isGreaterThan(0)), Schema.Literal("inf")]),
  truncation: Schema.Literals(["auto", "disabled"]),
  inputAudio: ownStruct({
    noiseReduction: ownStruct({ type: nonBlank }),
    transcription: ownStruct({ model: nonBlank, language: nonBlank }),
    turnDetection: ownStruct({
      type: nonBlank,
      eagerness: Schema.optionalKey(nonBlank),
      threshold: Schema.optionalKey(Schema.Finite),
      createResponse: Schema.Boolean,
      interruptResponse: Schema.Boolean,
    }),
  }),
  outputAudio: ownStruct({ voice: nonBlank, speed: Schema.Finite }),
  include: Schema.Array(Schema.String),
  tracing: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
});

/**
 * Realtime's prepared settings: its session without the Conversation's content. Runtime stores
 * them as they are and hands them back after a restart; Realtime composes them with the opening
 * content into the session it creates the call with.
 */
export type RealtimeSessionSettings = typeof realtimeSessionSettingsSchema.Type;

const decodeStoredSettings = Schema.decodeUnknownSync(realtimeSessionSettingsSchema, {
  onExcessProperty: "error",
});

/**
 * Realtime's prepared settings as Runtime stored them: the kit's own persisted format, which it
 * reads back at call creation and, after a restart, for each node it enters. Settings it does
 * not accept throw.
 */
export function decodeRealtimeSessionSettings(value: unknown): RealtimeSessionSettings {
  return decodeStoredSettings(value);
}

/** The models that Realtime's usage entries name, as its settings choose them. */
export function realtimeUsageModels(settings: RealtimeSessionSettings): RealtimeUsageModels {
  return {
    speechToSpeech: settings.model,
    speechToText: settings.inputAudio.transcription.model,
  };
}

/**
 * The session configuration OpenAI reports, which evolves independently of Runtime: each field
 * the summary reads, whatever its shape, and no other.
 */
const providerRealtimeSessionConfigSchema = Schema.Struct({
  model: Schema.optionalKey(Schema.Unknown),
  voice: Schema.optionalKey(Schema.Unknown),
  reasoning: Schema.optionalKey(Schema.Unknown),
  reasoning_effort: Schema.optionalKey(Schema.Unknown),
  reasoningEffort: Schema.optionalKey(Schema.Unknown),
  audio: Schema.optionalKey(Schema.Unknown),
  input_audio_noise_reduction: Schema.optionalKey(Schema.Unknown),
  input_noise_reduction: Schema.optionalKey(Schema.Unknown),
  turn_detection: Schema.optionalKey(Schema.Unknown),
  input_audio_transcription: Schema.optionalKey(Schema.Unknown),
});

const decodeProviderRealtimeSessionEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literals(["session.created", "session.updated"]),
    session: providerRealtimeSessionConfigSchema,
  }),
);

interface ProviderRealtimeSessionEventSummarizer {
  (event: unknown): ProviderRealtimeSessionSummary | null;
}

/**
 * Prepares Realtime's settings from the Run's start choices: the Start's execution settings, every
 * one named, and the participant's language, which OpenAI's transcription of the participant
 * uses, as Realtime supports it (`realtimeLanguages`). A reasoning effort of `none` sends no
 * reasoning effort.
 */
export function prepareRealtimeSettings(
  settings: RealtimeExecutionSettings,
  language: string,
): RealtimeSessionSettings {
  const effort = settings.reasoningEffort;

  return {
    model: settings.model,
    reasoning: effort === "none" ? null : { effort },
    outputModalities: ["audio"],
    toolChoice: "auto",
    maxOutputTokens: settings.maxOutputTokens,
    truncation: settings.truncation,
    inputAudio: {
      noiseReduction: { type: settings.inputNoiseReduction },
      transcription: { model: TRANSCRIPTION_MODEL, language },
      turnDetection: {
        type: "semantic_vad",
        eagerness: settings.semanticVadEagerness,
        createResponse: true,
        interruptResponse: false,
      },
    },
    outputAudio: { voice: settings.voice, speed: settings.speed },
    include: [],
    tracing: null,
  };
}

export function toProviderRealtimeSession(session: PreparedModelSession): ProviderRealtimeSession {
  return omitUndefined({
    type: "realtime",
    model: session.model,
    output_modalities: [...session.outputModalities],
    instructions: session.instructions.text,
    reasoning: session.reasoning === null ? undefined : { effort: session.reasoning.effort },
    tools: session.tools.map((tool) => ({
      type: tool.type,
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
    tool_choice: session.toolChoice ?? undefined,
    audio: {
      input: {
        noise_reduction:
          session.inputAudio.noiseReduction.type === "off"
            ? null
            : { type: session.inputAudio.noiseReduction.type },
        transcription: {
          model: session.inputAudio.transcription.model,
          language: session.inputAudio.transcription.language,
        },
        turn_detection: omitUndefined({
          type: session.inputAudio.turnDetection.type,
          eagerness: session.inputAudio.turnDetection.eagerness,
          threshold: session.inputAudio.turnDetection.threshold,
          create_response: session.inputAudio.turnDetection.createResponse,
          interrupt_response: session.inputAudio.turnDetection.interruptResponse,
        }),
      },
      output: {
        voice: session.outputAudio.voice,
        speed: session.outputAudio.speed,
      },
    },
    include: session.include.length === 0 ? undefined : [...session.include],
    tracing: session.tracing,
    truncation: session.truncation,
    max_output_tokens: session.maxOutputTokens,
  });
}

/** The summary of Realtime's settings, or of a session's, that Runtime keeps for diagnostics. */
export function summarizePreparedModelSession(
  session: Pick<
    PreparedModelSession,
    "model" | "reasoning" | "maxOutputTokens" | "inputAudio" | "outputAudio"
  >,
): PreparedModelSessionSummary {
  const turnDetection: MutablePreparedTurnDetectionSummary = {
    type: session.inputAudio.turnDetection.type,
    createResponse: session.inputAudio.turnDetection.createResponse,
    interruptResponse: session.inputAudio.turnDetection.interruptResponse,
  };

  if (session.inputAudio.turnDetection.eagerness !== undefined) {
    turnDetection.eagerness = session.inputAudio.turnDetection.eagerness;
  }

  if (session.inputAudio.turnDetection.threshold !== undefined) {
    turnDetection.threshold = session.inputAudio.turnDetection.threshold;
  }

  const summary: MutablePreparedModelSessionSummary = {
    model: session.model,
    voice: session.outputAudio.voice,
    maxOutputTokens: session.maxOutputTokens,
    inputNoiseReduction: {
      type: session.inputAudio.noiseReduction.type,
    },
    turnDetection,
  };

  if (session.reasoning !== null) summary.reasoningEffort = session.reasoning.effort;

  return summary;
}

export const summarizeProviderRealtimeSessionEvent: ProviderRealtimeSessionEventSummarizer = (
  event,
) => {
  const parsed = decodeProviderRealtimeSessionEvent(event);

  if (Option.isNone(parsed)) {
    return null;
  }

  const summary = buildRealtimeSessionSummary(parsed.value.session);

  return Object.values(summary).every((field) => field === undefined) ? null : summary;
};

function buildRealtimeSessionSummary(
  value: typeof providerRealtimeSessionConfigSchema.Type,
): ProviderRealtimeSessionSummary {
  const audio = asRecord(value.audio);
  const audioInput = asRecord(audio?.input);
  const audioOutput = asRecord(audio?.output);
  const reasoning = asRecord(value.reasoning);

  const noiseReduction =
    audioInput?.noise_reduction ?? value.input_audio_noise_reduction ?? value.input_noise_reduction;

  const turnDetection = audioInput?.turn_detection ?? value.turn_detection;
  const transcription = audioInput?.transcription ?? value.input_audio_transcription;

  return {
    model: asOptionalString(value.model),
    voice: asOptionalString(audioOutput?.voice ?? value.voice),
    reasoningEffort: asOptionalString(
      reasoning?.effort ?? value.reasoning_effort ?? value.reasoningEffort,
    ),
    inputNoiseReduction: summarizeInputNoiseReduction(noiseReduction),
    turnDetection: summarizeTurnDetection(turnDetection),
    transcription: summarizeTranscription(transcription),
  };
}

function summarizeInputNoiseReduction<Value>(
  value: Value,
): ProviderRealtimeSessionSummary["inputNoiseReduction"] {
  if (!isRecord(value)) {
    return undefined;
  }

  return { type: asOptionalString(value.type) };
}

function summarizeTurnDetection<Value>(
  value: Value,
): ProviderRealtimeSessionSummary["turnDetection"] {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    type: asOptionalString(value.type),
    createResponse: asOptionalBoolean(value.create_response ?? value.createResponse),
    interruptResponse: asOptionalBoolean(value.interrupt_response ?? value.interruptResponse),
    eagerness: asOptionalString(value.eagerness),
    threshold: asOptionalNumber(value.threshold),
  };
}

/** The participant's transcription a session names: its model and language, never a prompt. */
function summarizeTranscription<Value>(
  value: Value,
): ProviderRealtimeSessionSummary["transcription"] {
  if (!isRecord(value)) {
    return undefined;
  }

  return { model: asOptionalString(value.model), language: asOptionalString(value.language) };
}

function asOptionalString<Value>(value: Value): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalBoolean<Value>(value: Value): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asOptionalNumber<Value>(value: Value): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asRecord<Value>(value: Value): (Value & Record<string, unknown>) | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord<Value>(value: Value): value is Value & Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function omitUndefined<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
