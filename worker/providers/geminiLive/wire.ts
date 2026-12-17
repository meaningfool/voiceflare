/**
 * Gemini Live's `BidiGenerateContent` wire on `v1beta`, as the Gemini 4 Live probe found it
 * (docs/research/gemini-4-live-ws-probe-2026-12-08.md): the client messages the execution sends,
 * and the server's messages read into typed events, in the order they act.
 *
 * - Every server frame is binary UTF-8 JSON; the reader decodes it once. Empty `{}` frames are
 *   heartbeats interleaved with the audio, and read as nothing.
 * - A server message may carry several things at once: a reply's transcript delta rides on its
 *   audio, `turnComplete` carries the turn's `usageMetadata`. The reader orders them as they act:
 *   speech detection, the participant's transcript, the reply's transcript delta before the audio
 *   it rides on (the delta's words start where that audio starts), the audio, a tool call, a cut,
 *   the end of generation, the end of the turn, and `goAway` last.
 * - `promptTokenCount` is the context of that one generation, not a running total.
 *
 * Piece: providers/geminiLive
 * Implements: none
 * I/O: none; the connection (`connection.ts`) carries these.
 */
import { Option, Schema } from "effect";

/** Gemini's `BidiGenerateContent` endpoint, with no key in the URL: the key is a header. */
export const geminiLiveEndpoint =
  "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** The model's name, pinned: `gemini-4-live`, as Lab records it. */
export const geminiLiveModelName = "gemini-4-live";

/** The model, pinned, as Gemini's setup names it, whose resolved version each Run records. */
export const geminiLiveModel = `models/${geminiLiveModelName}`;

/** Where the model's metadata, and its resolved `version`, is read. */
export const geminiLiveModelUrl = `https://generativelanguage.googleapis.com/v1beta/${geminiLiveModel}`;

/** The participant's audio as Gemini takes it. */
const inputMimeType = "audio/pcm;rate=16000";

/** Gemini's turn handling for one Run: interruption and voice activity detection. */
export type GeminiTurnSettings = Readonly<{
  activityHandling: "START_OF_ACTIVITY_INTERRUPTS" | "NO_INTERRUPTION";
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW" | "END_SENSITIVITY_HIGH";
  silenceDurationMs: number;
}>;

/** What a Run's setup asks of Gemini. */
export type GeminiSetupRequest = Readonly<{
  instructions: string;
  voiceName: string;
  languageCode: string;
  turns: GeminiTurnSettings;
}>;

type Text = Readonly<{ text: string }>;

/** A tool as Gemini's session is given it. */
type GeminiTool = Readonly<{ name: string; description: string }>;

type ToolDeclarations = Readonly<{
  functionDeclarations: readonly Readonly<GeminiTool & { behavior: "BLOCKING" }>[];
}>;

/** The messages the execution sends Gemini. */
export type GeminiClientMessage =
  | Readonly<{
      setup: Readonly<{
        model: string;
        generationConfig: Readonly<{
          responseModalities: readonly ["AUDIO"];
          speechConfig: Readonly<{
            voiceConfig: Readonly<{ prebuiltVoiceConfig: Readonly<{ voiceName: string }> }>;
            languageCode: string;
          }>;
          thinkingConfig: Readonly<{ thinkingLevel: "MINIMAL" }>;
        }>;
        systemInstruction: Readonly<{ parts: readonly [Text] }>;
        realtimeInputConfig: Readonly<{
          automaticActivityDetection: Readonly<{
            endOfSpeechSensitivity: string;
            silenceDurationMs: number;
          }>;
          activityHandling: string;
        }>;
        inputAudioTranscription: Readonly<Record<never, never>>;
        outputAudioTranscription: Readonly<Record<never, never>>;
      }>;
    }>
  | Readonly<{ realtimeInput: Readonly<{ audio: Readonly<{ mimeType: string; data: string }> }> }>
  | Readonly<{
      clientContent: Readonly<{
        turns: readonly [Readonly<{ role: "user"; parts: readonly [Text] }>];
        turnComplete: true;
      }>;
    }>
  /** Replaces the session's tools mid-call: the list is wrapped, `{tools: []}` closes with `1007`. */
  | Readonly<{
      contextUpdate: Readonly<{ tools: Readonly<{ tools: readonly ToolDeclarations[] }> }>;
    }>
  | Readonly<{
      toolResponse: Readonly<{
        functionResponses: readonly Readonly<{
          id: string;
          name: string;
          response: Readonly<{ result: string }>;
        }>[];
      }>;
    }>;

/**
 * The setup message: model, voice, language, thinking, turn handling, transcripts. It offers no
 * tools: they are given once the opening is over (`toolsOnMessage`), so that Gemini cannot call one
 * during it (#114).
 */
export function setupMessage(request: GeminiSetupRequest): GeminiClientMessage {
  return {
    setup: {
      model: geminiLiveModel,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: request.voiceName } },
          languageCode: request.languageCode,
        },
        thinkingConfig: { thinkingLevel: "MINIMAL" },
      },
      systemInstruction: { parts: [{ text: request.instructions }] },
      realtimeInputConfig: {
        automaticActivityDetection: {
          endOfSpeechSensitivity: request.turns.endOfSpeechSensitivity,
          silenceDurationMs: request.turns.silenceDurationMs,
        },
        activityHandling: request.turns.activityHandling,
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

/** One frame of the participant's 16 kHz PCM, as Gemini takes it: base64 inside JSON. */
export function audioMessage(pcm: Uint8Array): GeminiClientMessage {
  return { realtimeInput: { audio: { mimeType: inputMimeType, data: base64Of(pcm) } } };
}

/** A user turn of text that completes the turn: the model answers it, cutting a reply in flight. */
export function promptMessage(text: string): GeminiClientMessage {
  return { clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } };
}

/** Gives the session its tools, mid-call: Gemini sends no reply to it, and starts no turn. */
export function toolsOnMessage(tools: readonly GeminiTool[]): GeminiClientMessage {
  const functionDeclarations = tools.map(({ name, description }) => ({
    name,
    description,
    behavior: "BLOCKING" as const,
  }));

  return { contextUpdate: { tools: { tools: [{ functionDeclarations }] } } };
}

/** Removes every tool from the session, mid-call. */
export const toolsOffMessage: GeminiClientMessage = { contextUpdate: { tools: { tools: [] } } };

/** A tool call's fixed answer. */
export function toolResponseMessage(id: string, name: string): GeminiClientMessage {
  return { toolResponse: { functionResponses: [{ id, name, response: { result: "ok" } }] } };
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";

  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));

  return btoa(binary);
}

/** The bytes `base64` encodes; null when it is not valid base64. */
function bytesOf(base64: string): Uint8Array | null {
  let binary: string;

  try {
    binary = atob(base64);
  } catch {
    return null;
  }

  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  return bytes;
}

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const optionalText = Schema.optional(Schema.String);

const ModalityCount = Schema.Struct({
  modality: Schema.String,
  tokenCount: Schema.optional(count),
});

const UsageMetadata = Schema.Struct({
  promptTokenCount: Schema.optional(count),
  responseTokenCount: Schema.optional(count),
  thoughtsTokenCount: Schema.optional(count),
  promptTokensDetails: Schema.optional(Schema.Array(ModalityCount)),
  responseTokensDetails: Schema.optional(Schema.Array(ModalityCount)),
});

/** Gemini's account of one turn: the context it read, what it said, what it thought. */
export type GeminiUsage = typeof UsageMetadata.Type;

const Part = Schema.Struct({
  inlineData: Schema.optional(Schema.Struct({ mimeType: optionalText, data: Schema.String })),
});

/**
 * One server message, as far as the execution reads it; Gemini adds fields freely, and the
 * reader ignores those it does not name.
 */
const ServerMessage = Schema.Struct({
  setupComplete: Schema.optional(Schema.Struct({})),
  serverContent: Schema.optional(
    Schema.Struct({
      modelTurn: Schema.optional(Schema.Struct({ parts: Schema.optional(Schema.Array(Part)) })),
      outputTranscription: Schema.optional(Schema.Struct({ text: optionalText })),
      inputTranscription: Schema.optional(Schema.Struct({ text: optionalText })),
      generationComplete: Schema.optional(Schema.Boolean),
      turnComplete: Schema.optional(Schema.Boolean),
      interrupted: Schema.optional(Schema.Boolean),
    }),
  ),
  usageMetadata: Schema.optional(UsageMetadata),
  toolCall: Schema.optional(
    Schema.Struct({
      functionCalls: Schema.optional(
        Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
      ),
    }),
  ),
  voiceActivity: Schema.optional(Schema.Struct({ type: Schema.String })),
  goAway: Schema.optional(Schema.Struct({ timeLeft: optionalText })),
});

const decodeServerMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ServerMessage));

/** What a server message says, one thing at a time, in the order it acts. */
export type GeminiEvent =
  | Readonly<{ kind: "setup_complete" }>
  | Readonly<{ kind: "activity_start" }>
  | Readonly<{ kind: "activity_end" }>
  | Readonly<{ kind: "input_transcript"; text: string }>
  | Readonly<{ kind: "output_transcript"; text: string }>
  | Readonly<{ kind: "audio"; pcm: Uint8Array }>
  | Readonly<{ kind: "tool_call"; id: string; name: string }>
  | Readonly<{ kind: "interrupted" }>
  | Readonly<{ kind: "generation_complete" }>
  | Readonly<{ kind: "turn_complete"; usage: GeminiUsage | null }>
  | Readonly<{ kind: "go_away" }>;

/** What a frame held: its events, or a frame the reader could not read, which is a failure. */
export type ReadFrame =
  | Readonly<{ ok: true; events: readonly GeminiEvent[]; kinds: readonly string[] }>
  | Readonly<{ ok: false }>;

const FrameBytes = Schema.Union([Schema.String, Schema.instanceOf(ArrayBuffer)]);

const decodeFrame = Schema.decodeUnknownOption(FrameBytes);

/** Reads one server frame into its events; an empty `{}` heartbeat holds none. */
export function readServerFrame(data: unknown): ReadFrame {
  // Gemini's frames are binary UTF-8; a test's may be text.
  const frame = decodeFrame(data);

  if (Option.isNone(frame)) return { ok: false };
  const text =
    typeof frame.value === "string" ? frame.value : new TextDecoder().decode(frame.value);
  const decoded = decodeServerMessage(text);

  if (Option.isNone(decoded)) return { ok: false };
  const message = decoded.value;
  const events: GeminiEvent[] = [];
  const content = message.serverContent;

  if (message.setupComplete !== undefined) events.push({ kind: "setup_complete" });

  if (message.voiceActivity?.type === "ACTIVITY_START") events.push({ kind: "activity_start" });

  const input = content?.inputTranscription?.text;

  if (input !== undefined && input !== "") events.push({ kind: "input_transcript", text: input });

  if (message.voiceActivity?.type === "ACTIVITY_END") events.push({ kind: "activity_end" });

  const output = content?.outputTranscription?.text;

  if (output !== undefined && output !== "")
    events.push({ kind: "output_transcript", text: output });

  for (const part of content?.modelTurn?.parts ?? []) {
    const encoded = part.inlineData?.data;

    if (encoded === undefined || encoded === "") continue;
    const pcm = bytesOf(encoded);

    // Audio that does not decode refuses the whole frame: none of its other events acts either.
    if (pcm === null) return { ok: false };
    events.push({ kind: "audio", pcm });
  }

  for (const call of message.toolCall?.functionCalls ?? [])
    events.push({ kind: "tool_call", id: call.id, name: call.name });

  if (content?.interrupted === true) events.push({ kind: "interrupted" });

  if (content?.generationComplete === true) events.push({ kind: "generation_complete" });

  if (content?.turnComplete === true)
    events.push({ kind: "turn_complete", usage: message.usageMetadata ?? null });

  if (message.goAway !== undefined) events.push({ kind: "go_away" });

  return { ok: true, events, kinds: Object.keys(message) };
}
