import type { ProviderEventFields } from "./diagnostics.ts";
import { summarizeProviderRealtimeSessionEvent } from "./preparedModelSession.ts";
import type { ParsedProviderEvent, ProviderEventRecord } from "./providerEvents.ts";

const maxArrayItems = 8;

/**
 * An OpenAI server event's record payload (`realtime.provider_event_observed`): its type, ids,
 * audio offsets, status, items and session settings, and an error's codes, without its content:
 * an error's `message` is free text, which Runtime does not carry. The record's kind names its
 * source.
 */
export function compactRealtimeEventPayload(
  event: ParsedProviderEvent,
  type = asOptionalString(asRecord(event)?.type),
): ProviderEventFields {
  const value = asRecord(event);
  const item = compactProviderItem(value?.item);
  const response = compactProviderResponse(value?.response, type === "response.done");

  return {
    eventId: asOptionalString(value?.event_id),
    providerEventType: asOptionalString(type) ?? "unknown",
    itemId: asOptionalString(value?.item_id) ?? item?.id,
    responseId: asOptionalString(value?.response_id) ?? response?.id,
    previousItemId: asOptionalString(value?.previous_item_id),
    outputIndex: asOptionalNumber(value?.output_index),
    contentIndex: asOptionalNumber(value?.content_index),
    audioStartMs: asOptionalNumber(value?.audio_start_ms),
    audioEndMs: asOptionalNumber(value?.audio_end_ms),
    status: asOptionalString(value?.status),
    statusDetails: compactStatusDetails(value?.status_details),
    item,
    response,
    session: summarizeProviderRealtimeSessionEvent(event) ?? undefined,
    error: compactProviderError(value?.error),
  };
}

type Item = NonNullable<ProviderEventFields["item"]>;

function compactProviderResponse(
  value: ParsedProviderEvent | undefined,
  includeOutputUsage: boolean,
): ProviderEventFields["response"] {
  const record = asRecord(value);

  if (record === undefined) {
    return undefined;
  }

  const output = Array.isArray(record.output)
    ? record.output.slice(0, maxArrayItems).flatMap((candidate): Item[] => {
        const compact = compactProviderItem(candidate);

        return compact === undefined ? [] : [compact];
      })
    : undefined;

  const reportedOutputTokens = asRecord(record.usage)?.output_tokens;

  const outputTokens =
    includeOutputUsage &&
    typeof reportedOutputTokens === "number" &&
    Number.isSafeInteger(reportedOutputTokens) &&
    reportedOutputTokens >= 0
      ? reportedOutputTokens
      : undefined;

  return {
    id: asOptionalString(record.id),
    status: asOptionalString(record.status),
    statusDetails: compactStatusDetails(record.status_details),
    output: output === undefined || output.length === 0 ? undefined : output,
    outputTokens,
  };
}

function compactProviderItem(value: ParsedProviderEvent | undefined): Item | undefined {
  const record = asRecord(value);

  if (record === undefined) {
    return undefined;
  }

  return {
    id: asOptionalString(record.id),
    type: asOptionalString(record.type),
    role: asOptionalString(record.role),
    status: asOptionalString(record.status),
  };
}

function compactProviderError(
  value: ParsedProviderEvent | undefined,
): ProviderEventFields["error"] {
  const record = asRecord(value);

  if (record === undefined) {
    return undefined;
  }

  return {
    type: asOptionalString(record.type),
    code: asOptionalString(record.code),
    param: asOptionalString(record.param),
    eventId: asOptionalString(record.event_id),
  };
}

function compactStatusDetails(
  value: ParsedProviderEvent | undefined,
): ProviderEventFields["statusDetails"] {
  const record = asRecord(value);

  if (record === undefined) {
    return undefined;
  }

  return { type: asOptionalString(record.type), reason: asOptionalString(record.reason) };
}

function asOptionalString<Value>(value: Value): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalNumber<Value>(value: Value): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: ParsedProviderEvent | undefined): ProviderEventRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
