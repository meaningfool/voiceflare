import { Option, Schema } from "effect";
import type { ConversationToolInvocation } from "../../runtime/nodeContentContracts.ts";
import { compactRealtimeEventPayload } from "./providerRuntimeEvents.ts";
import type { ProviderEventFields } from "./diagnostics.ts";

export type ParsedProviderEvent =
  | string
  | number
  | boolean
  | null
  | ParsedProviderEvent[]
  | ProviderEventRecord;

export interface ProviderEventRecord {
  readonly [key: string]: ParsedProviderEvent;
}

/**
 * A provider message's JSON, as `JSON.parse` reads it: OpenAI's events evolve independently, so
 * every JSON value is kept for the readers that pick their fields from it. `JSON.parse` gives only
 * JSON values, so its result's own kind is checked, not each nested value: an event may nest
 * deeper than a recursive decode reaches. A number may be one `JSON.parse` reads as infinite,
 * such as `1e400`.
 */
const ProviderEvent = Schema.declare(
  (value): value is ParsedProviderEvent =>
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    Array.isArray(value) ||
    (typeof value === "object" &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)),
);

const decodeProviderJson = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderEvent));

/** A binary message's size, as an `ArrayBuffer` or a `Blob` names it. */
const BinaryProviderMessage = Schema.Struct({
  byteLength: Schema.optionalKey(Schema.Unknown),
  size: Schema.optionalKey(Schema.Unknown),
});

/** A side connection message: its text, or a binary message, whose size may be unreadable. */
const decodeProviderIngress = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, BinaryProviderMessage]),
);

type ProviderIngressData =
  | Readonly<{ kind: "text"; value: string }>
  | Readonly<{ kind: "binary"; byteLength: number | null }>;

function providerIngress(
  message: Option.Option<string | typeof BinaryProviderMessage.Type>,
): ProviderIngressData {
  return Option.match(message, {
    onNone: () => ({ kind: "binary", byteLength: null }),
    onSome: (message): ProviderIngressData => {
      if (typeof message === "string") return { kind: "text", value: message };
      const byteLength = message.byteLength ?? message.size;

      return { kind: "binary", byteLength: typeof byteLength === "number" ? byteLength : null };
    },
  });
}

export interface ProviderEventSummary {
  [key: string]: ParsedProviderEvent | ProviderErrorSummary | undefined;
  sequence?: number;
  type?: string;
  event_id?: string;
  session_id?: string;
  conversation_id?: string;
  item_id?: string;
  response_id?: string;
  status?: string;
  transcript?: string;
  usage?: ParsedProviderEvent;
  error?: ProviderErrorSummary;
}

interface ProviderErrorSummary {
  [key: string]: string | undefined;
  type?: string;
  code?: string;
  message?: string;
  param?: string;
  event_id?: string;
}

export type ProviderEventError = Readonly<{
  message: string;
  code?: string;
  reportAsDegradation: boolean;
}>;

export type NormalizedProviderEvent = Readonly<{
  type: string;
  diagnosticSummary: ProviderEventSummary;
  runtimeEventPayload: ProviderEventFields;
  toolInvocations: readonly ConversationToolInvocation[];
  error: ProviderEventError | null;
}>;

/** A side connection message as the event its readers share; binary messages carry only a size. */
export function parseRealtimeEvent(data: unknown): ParsedProviderEvent {
  const ingress = providerIngress(decodeProviderIngress(data));

  return ingress.kind === "binary"
    ? { type: "binary_message", byteLength: ingress.byteLength }
    : decodeProviderText(ingress.value);
}

/**
 * One provider message reaches several decoders: the event normalization and the Realtime
 * execution's own readers. Its text is decoded once, and the parsed value is shared by those
 * decoders, which only read it.
 */
let lastDecodedText: Readonly<{ text: string; event: ParsedProviderEvent }> | null = null;

function decodeProviderText(text: string): ParsedProviderEvent {
  if (lastDecodedText?.text === text) return lastDecodedText.event;

  const event = Option.getOrElse(decodeProviderJson(text), (): ParsedProviderEvent => ({
    type: "unparseable_text",
    preview: text.slice(0, 200),
  }));

  lastDecodedText = { text, event };

  return event;
}

export function normalizeProviderRealtimeEvent(data: unknown): NormalizedProviderEvent {
  const ingress = providerIngress(decodeProviderIngress(data));

  const event =
    ingress.kind === "text"
      ? decodeProviderText(ingress.value)
      : ({ type: "binary_message", byteLength: ingress.byteLength } satisfies ParsedProviderEvent);

  const value = asRecord(event);
  const type = asOptionalString(value?.type) ?? "unknown";
  const error = asRecord(value?.error);
  const errorCode = asOptionalString(error?.code);

  let normalizedError: ProviderEventError | null = null;

  if (type === "error") {
    const message =
      asOptionalString(error?.message) ??
      asOptionalString(value?.message) ??
      "OpenAI sideband provider error observed.";

    // Nothing to settle and nothing to cancel are answers to Ending's steps, not faults.
    const reportAsDegradation =
      errorCode !== "input_audio_buffer_commit_empty" && errorCode !== "response_cancel_not_active";

    normalizedError =
      errorCode === undefined
        ? { message, reportAsDegradation }
        : { message, code: errorCode, reportAsDegradation };
  }

  return {
    type,
    diagnosticSummary: summarizeRealtimeEventWithoutSequence(event),
    runtimeEventPayload: compactRealtimeEventPayload(event, type),
    toolInvocations:
      type === "response.done" || type === "response.function_call_arguments.done"
        ? getProviderToolInvocations(event)
        : [],
    error: normalizedError,
  };
}

function summarizeRealtimeEventWithoutSequence(event: ParsedProviderEvent): ProviderEventSummary {
  const value = asRecord(event);
  const response = asRecord(value?.response);
  const responseOutput = Array.isArray(response?.output) ? response.output : [];
  const firstOutput = asRecord(responseOutput[0]);
  const session = asRecord(value?.session);
  const error = asRecord(value?.error);

  const summary: ProviderEventSummary = {};
  const type = asOptionalString(value?.type);
  const eventId = asOptionalString(value?.event_id);
  const sessionId = asOptionalString(session?.id);
  const conversationId = asOptionalString(response?.conversation_id ?? value?.conversation_id);

  const itemId =
    asOptionalString(value?.item_id) ??
    asOptionalString(asRecord(value?.item)?.id) ??
    asOptionalString(firstOutput?.id);

  const responseId = asOptionalString(value?.response_id) ?? asOptionalString(response?.id);
  const status = asOptionalString(response?.status) ?? asOptionalString(value?.status);
  const transcript = asOptionalString(value?.transcript);

  if (type !== undefined) summary.type = type;

  if (eventId !== undefined) summary.event_id = eventId;

  if (sessionId !== undefined) summary.session_id = sessionId;

  if (conversationId !== undefined) summary.conversation_id = conversationId;

  if (itemId !== undefined) summary.item_id = itemId;

  if (responseId !== undefined) summary.response_id = responseId;

  if (status !== undefined) summary.status = status;

  if (transcript !== undefined) summary.transcript = transcript;

  if (response?.usage !== undefined) summary.usage = response.usage;

  if (error !== undefined) summary.error = compactProviderError(error);

  return summary;
}

/** Decode function-call facts in original order; authoritative observations admit terminal forms. */
export function getProviderToolInvocations(
  event: ParsedProviderEvent,
): readonly ConversationToolInvocation[] {
  const envelope = asRecord(event);
  const type = asOptionalString(envelope?.type);
  const response = asRecord(envelope?.response);

  const responseId =
    asOptionalIdentifier(envelope?.response_id) ??
    asOptionalIdentifier(envelope?.responseId) ??
    asOptionalIdentifier(response?.id);

  const invocations: ConversationToolInvocation[] = [];
  collectToolInvocations(event, responseId, type, invocations);

  return invocations;
}

function collectToolInvocations(
  value: ParsedProviderEvent,
  responseId: string | undefined,
  type: string | undefined,
  invocations: ConversationToolInvocation[],
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectToolInvocations(item, responseId, type, invocations);

    return;
  }

  const record = asRecord(value);

  if (record === undefined) return;

  if (
    (record.type === "function_call" || record.type === "response.function_call_arguments.done") &&
    typeof record.name === "string"
  ) {
    const callId = asOptionalIdentifier(record.call_id) ?? asOptionalIdentifier(record.callId);

    const itemId =
      asOptionalString(record.item_id) ??
      asOptionalString(record.itemId) ??
      asOptionalString(record.id);

    const outputId =
      responseId ??
      asOptionalIdentifier(record.response_id) ??
      asOptionalIdentifier(record.responseId);

    const invocation: MutableConversationToolInvocation = { toolName: record.name };

    if (type !== undefined) invocation.type = type;

    if (callId !== undefined) invocation.callId = callId;

    if (itemId !== undefined) invocation.itemId = itemId;

    if (outputId !== undefined) invocation.responseId = outputId;

    if (Object.hasOwn(record, "arguments")) invocation.arguments = record.arguments;
    invocations.push(invocation);

    return;
  }

  for (const item of Object.values(record))
    collectToolInvocations(item, responseId, type, invocations);
}

function compactProviderError(value: ProviderEventRecord): ProviderErrorSummary {
  const summary: ProviderErrorSummary = {};
  const type = asOptionalString(value.type);
  const code = asOptionalString(value.code);
  const message = asOptionalString(value.message);
  const param = asOptionalString(value.param);
  const eventId = asOptionalString(value.event_id);

  if (type !== undefined) summary.type = type;

  if (code !== undefined) summary.code = code;

  if (message !== undefined) summary.message = message;

  if (param !== undefined) summary.param = param;

  if (eventId !== undefined) summary.event_id = eventId;

  return summary;
}

function asOptionalString(value: ParsedProviderEvent | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalIdentifier(value: ParsedProviderEvent | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();

  return normalized.length > 0 ? normalized : undefined;
}

function asRecord(value: ParsedProviderEvent | undefined): ProviderEventRecord | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: ParsedProviderEvent | undefined): value is ProviderEventRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type MutableConversationToolInvocation = {
  -readonly [Key in keyof ConversationToolInvocation]: ConversationToolInvocation[Key];
};
