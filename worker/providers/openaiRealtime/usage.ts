import { Option, Schema } from "effect";
import { ownStruct } from "../../shared/structs.ts";
import type {
  ConversationUsageEvidence,
  ExpectedUsageEvidence,
  RuntimeUsageNormalization,
} from "../../runtime/runtimeUsage.ts";
import type {
  RuntimeUsageObservation,
  UsageDeclaration,
} from "../../shared/contracts/runtimeTerminalResult.ts";

const speechMeasures = [
  "uncached_input_text",
  "cached_input_text",
  "uncached_input_audio",
  "cached_input_audio",
  "output_text",
  "output_audio",
] as const;

const transcriptionMeasures = ["input_audio", "input_text", "output_text"] as const;

/**
 * What Realtime reports: OpenAI's tokens of each response of its speech-to-speech model, and of
 * each participant transcription of its transcription model.
 */
export const realtimeUsageDeclarations: readonly UsageDeclaration[] = Object.freeze([
  ...speechMeasures.map((measure) => ({
    componentRole: "speech_to_speech",
    provider: "openai",
    measure,
    unit: "token" as const,
  })),
  ...transcriptionMeasures.map((measure) => ({
    componentRole: "speech_to_text",
    provider: "openai",
    measure,
    unit: "token" as const,
  })),
]);

/** The models Realtime's usage entries name: its speech-to-speech and its transcription model. */
export type RealtimeUsageModels = Readonly<{
  speechToSpeech: string;
  speechToText: string;
}>;

/** One usage entry as OpenAI reports it, before Realtime names the model that produced it. */
type RealtimeUsageMeasurement = Omit<RuntimeUsageObservation, "model">;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const realtimeUsage = ownStruct({
  total_tokens: count,
  input_tokens: count,
  output_tokens: count,
  input_token_details: ownStruct({
    text_tokens: count,
    audio_tokens: count,
    image_tokens: count,
    cached_tokens: count,
    cached_tokens_details: ownStruct({
      text_tokens: count,
      audio_tokens: count,
      image_tokens: count,
    }),
  }),
  output_token_details: ownStruct({
    text_tokens: count,
    audio_tokens: count,
  }),
}).check(
  Schema.makeFilter((usage) => {
    const input = usage.input_token_details;
    const cached = input.cached_tokens_details;
    const output = usage.output_token_details;

    return (
      (usage.total_tokens === usage.input_tokens + usage.output_tokens &&
        usage.input_tokens === input.text_tokens + input.audio_tokens + input.image_tokens &&
        usage.output_tokens === output.text_tokens + output.audio_tokens &&
        input.cached_tokens === cached.text_tokens + cached.audio_tokens + cached.image_tokens &&
        input.image_tokens === 0 &&
        cached.image_tokens === 0 &&
        cached.text_tokens <= input.text_tokens &&
        cached.audio_tokens <= input.audio_tokens) ||
      "Realtime usage totals are inconsistent."
    );
  }),
);

const transcriptionUsage = ownStruct({
  type: Schema.Literal("tokens"),
  total_tokens: count,
  input_tokens: count,
  output_tokens: count,
  input_token_details: ownStruct({
    audio_tokens: count,
    text_tokens: count,
  }),
}).check(
  Schema.makeFilter(
    (usage) =>
      (usage.total_tokens === usage.input_tokens + usage.output_tokens &&
        usage.input_tokens ===
          usage.input_token_details.audio_tokens + usage.input_token_details.text_tokens) ||
      "Transcription usage totals are inconsistent.",
  ),
);

// OpenAI owns these independently evolving provider payloads. The accepted
// variants are deliberately finite; unknown fields are ignored, while any
// incompatible or internally inconsistent operation is rejected as a whole. Only own fields
// are read, as `JSON.parse` gives them.
const decodeRealtimeUsage = Schema.decodeUnknownOption(realtimeUsage);
const decodeTranscriptionUsage = Schema.decodeUnknownOption(transcriptionUsage);

function realtimeMeasurements(usage: typeof realtimeUsage.Type) {
  const input = usage.input_token_details;
  const cached = input.cached_tokens_details;
  const output = usage.output_token_details;

  return compact([
    speechMeasurement("uncached_input_text", input.text_tokens - cached.text_tokens),
    speechMeasurement("cached_input_text", cached.text_tokens),
    speechMeasurement("uncached_input_audio", input.audio_tokens - cached.audio_tokens),
    speechMeasurement("cached_input_audio", cached.audio_tokens),
    speechMeasurement("output_text", output.text_tokens),
    speechMeasurement("output_audio", output.audio_tokens),
  ]);
}

function transcriptionMeasurements(usage: typeof transcriptionUsage.Type) {
  return compact([
    transcriptionMeasurement("input_audio", usage.input_token_details.audio_tokens),
    transcriptionMeasurement("input_text", usage.input_token_details.text_tokens),
    transcriptionMeasurement("output_text", usage.output_tokens),
  ]);
}

/**
 * A response's `response.done` usage as Realtime's usage entries, naming the speech-to-speech
 * model. Without the model, or with usage it does not accept, the response's usage is invalid.
 */
export function normalizeRealtimeUsage(
  value: unknown,
  models: RealtimeUsageModels | undefined,
): RuntimeUsageNormalization {
  const measurements = Option.map(decodeRealtimeUsage(value), realtimeMeasurements);

  return attribute(Option.getOrNull(measurements), models?.speechToSpeech);
}

/**
 * A participant transcription's terminal usage as Realtime's usage entries, naming the
 * transcription model. Without the model, or with usage it does not accept, it is invalid.
 */
export function normalizeTranscriptionUsage(
  value: unknown,
  models: RealtimeUsageModels | undefined,
): RuntimeUsageNormalization {
  const measurements = Option.map(decodeTranscriptionUsage(value), transcriptionMeasurements);

  return attribute(Option.getOrNull(measurements), models?.speechToText);
}

function attribute(
  measurements: readonly RealtimeUsageMeasurement[] | null,
  model: string | undefined,
): RuntimeUsageNormalization {
  if (measurements === null || model === undefined) return { status: "invalid" };

  return {
    status: "valid",
    observations: measurements.map((measurement) => ({ ...measurement, model })),
  };
}

function speechMeasurement(
  measure: (typeof speechMeasures)[number],
  quantity: number,
): RealtimeUsageMeasurement {
  return {
    componentRole: "speech_to_speech",
    provider: "openai",
    measure,
    unit: "token",
    quantity,
  };
}

function transcriptionMeasurement(
  measure: (typeof transcriptionMeasures)[number],
  quantity: number,
): RealtimeUsageMeasurement {
  return {
    componentRole: "speech_to_text",
    provider: "openai",
    measure,
    unit: "token",
    quantity,
  };
}

function compact(
  measurements: readonly RealtimeUsageMeasurement[],
): readonly RealtimeUsageMeasurement[] {
  return measurements.filter((item) => item.quantity !== 0);
}

/** A response that started will report its usage when it is done. */
export function expectedResponseUsage(responseId: string): readonly ConversationUsageEvidence[] {
  return [{ status: "expected", componentRole: "speech_to_speech", key: responseKey(responseId) }];
}

/** A done or cancelled response settles its usage with its `response.done` usage. */
export function settledResponseUsage(
  responseId: string,
  usage: RuntimeUsageNormalization,
): readonly ConversationUsageEvidence[] {
  return [settled({ componentRole: "speech_to_speech", key: responseKey(responseId) }, usage)];
}

/** A committed participant item will report the usage of its transcription. */
export function expectedTranscriptionUsage(itemId: string): readonly ExpectedUsageEvidence[] {
  return [{ status: "expected", componentRole: "speech_to_text", key: transcriptionKey(itemId) }];
}

/**
 * The item's transcription settles its usage: once per content part when it completed, with
 * its usage, and with unknown usage when it failed.
 */
export function settledTranscriptionUsage(
  itemId: string,
  outcome:
    | Readonly<{
        kind: "completed";
        contentIndex: number | undefined;
        usage: RuntimeUsageNormalization;
      }>
    | Readonly<{ kind: "failed" }>,
): readonly ConversationUsageEvidence[] {
  const pendingKey = transcriptionKey(itemId);

  return outcome.kind === "completed"
    ? [
        settled(
          {
            componentRole: "speech_to_text",
            key: `${pendingKey}:${outcome.contentIndex ?? "unknown"}`,
            pendingKey,
          },
          outcome.usage,
        ),
      ]
    : [
        {
          status: "unavailable",
          componentRole: "speech_to_text",
          key: `${pendingKey}:failed`,
          pendingKey,
        },
      ];
}

function responseKey(responseId: string): string {
  return `speech_to_speech:${responseId}`;
}

function transcriptionKey(itemId: string): string {
  return `speech_to_text:${itemId}`;
}

function settled(
  identity: Readonly<{ componentRole: string; key: string; pendingKey?: string }>,
  usage: RuntimeUsageNormalization,
): ConversationUsageEvidence {
  return usage.status === "valid"
    ? { ...identity, status: "satisfied", measurements: usage.observations }
    : { ...identity, status: "unavailable" };
}
