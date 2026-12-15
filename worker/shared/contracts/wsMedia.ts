// The `ws-media-v1` wire (docs/plans/ws-media-v1.md): one WebSocket per Run between the page and
// the Run's object. Binary frames are audio and nothing else: raw 16 kHz PCM16 LE from the page,
// 20 ms a frame, and raw 24 kHz PCM16 LE from the object, 20 ms a frame, paced at real time. An
// output's audio is every binary frame between its `output.started` and its `output.ended` or
// `output.cancelled`; outputs never overlap. Text frames are JSON control messages, decoded strictly
// on both ends: the object's `output.*` and `media.ending`, the page's diagnostic `output.played`.
// Neutral: no provider's name appears here, so every execution that carries its audio through the
// object, Gemini Live and Cascade, speaks it.
import { Option, Schema } from "effect";
import type { RuntimeEndingStrategy } from "./runtimeEnding.ts";

/** The audio the page sends: 16-bit little-endian PCM, mono, at 16 kHz. */
const wsMediaInputFormat = Object.freeze({
  encoding: "pcm16le",
  sampleRateHz: 16_000,
  channels: 1,
} as const);

/** The audio the page plays: 16-bit little-endian PCM, mono, at 24 kHz. */
export const wsMediaOutputFormat = Object.freeze({
  encoding: "pcm16le",
  sampleRateHz: 24_000,
  channels: 1,
} as const);

/** The formats a `ws-media-v1` Start's reply names (`wsMediaReplySchema`). */
export const wsMediaFormats = Object.freeze({
  input: wsMediaInputFormat,
  output: wsMediaOutputFormat,
});

/** How long `bytes` of PCM16 mono audio last at `sampleRateHz`, in milliseconds. */
export function pcm16DurationMs(bytes: number, sampleRateHz: number): number {
  return (Math.floor(bytes / 2) / sampleRateHz) * 1000;
}

const outputId = Schema.NonEmptyString;

const strategy = Schema.Literals(["graceful_agent_completion", "hard_stop"]);

/** What the object tells the page, as JSON text frames. */
const ObjectControl = Schema.Union([
  Schema.Struct({ type: Schema.Literal("output.started"), outputId }),
  Schema.Struct({
    type: Schema.Literal("output.ended"),
    outputId,
    chunkCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({ type: Schema.Literal("output.cancelled"), outputId }),
  Schema.Struct({ type: Schema.Literal("output.failed"), outputId, code: Schema.NonEmptyString }),
  /** The last control message before the object closes the attachment: how the media ends. */
  Schema.Struct({ type: Schema.Literal("media.ending"), strategy }),
]);

export type WsMediaObjectControl = typeof ObjectControl.Type;

/** What the page tells the object: an output finished playing, a diagnostic only. */
const PageControl = Schema.Struct({ type: Schema.Literal("output.played"), outputId });

export type WsMediaPageControl = typeof PageControl.Type;

const strict = { onExcessProperty: "error" } as const;

const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(ObjectControl), strict);
const decodePage = Schema.decodeUnknownOption(Schema.fromJsonString(PageControl), strict);

/** A text frame from the object, decoded; none when it is not one the object sends. */
export function readObjectControl(text: string): WsMediaObjectControl | null {
  return Option.getOrNull(decodeObject(text));
}

/** A text frame from the page, decoded; none when it is not one the page sends. */
export function readPageControl(text: string): WsMediaPageControl | null {
  return Option.getOrNull(decodePage(text));
}

/** A control message as the object sends it. */
export function objectControlText(control: WsMediaObjectControl): string {
  return JSON.stringify(control);
}

/** The page's diagnostic that an output finished playing, as it sends it. */
export function outputPlayedText(id: string): string {
  return JSON.stringify({ type: "output.played", outputId: id } satisfies WsMediaPageControl);
}

/** `media.ending`, typed by the strategy `runtime.ending` names. */
export function mediaEnding(ending: RuntimeEndingStrategy): WsMediaObjectControl {
  return { type: "media.ending", strategy: ending };
}
