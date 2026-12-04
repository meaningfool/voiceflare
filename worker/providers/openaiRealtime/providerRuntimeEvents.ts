import type { ProviderEventFields } from "./diagnostics.ts";
import { summarizeProviderRealtimeSessionEvent } from "./preparedModelSession.ts";
import type { ParsedProviderEvent, ProviderEventRecord } from "./providerEvents.ts";

const maxStringLength = 500;
const maxArrayItems = 8;

/**
 * An OpenAI server event's record payload (`realtime.provider_event_observed`): its type, ids,
 * audio offsets, status, items and session settings, and an error's code and message, without
 * its content. Every string is redacted of secrets; the record's kind names its source.
 */
export function compactRealtimeEventPayload(
  event: ParsedProviderEvent,
  type = asOptionalString(asRecord(event)?.type),
): ProviderEventFields {
  const value = asRecord(event);
  const item = compactProviderItem(value?.item);
  const response = compactProviderResponse(value?.response, type === "response.done");

  return {
    eventId: redactedString(value?.event_id),
    providerEventType: redactedString(type) ?? "unknown",
    itemId: redactedString(value?.item_id) ?? item?.id,
    responseId: redactedString(value?.response_id) ?? response?.id,
    previousItemId: redactedString(value?.previous_item_id),
    outputIndex: asOptionalNumber(value?.output_index),
    contentIndex: asOptionalNumber(value?.content_index),
    audioStartMs: asOptionalNumber(value?.audio_start_ms),
    audioEndMs: asOptionalNumber(value?.audio_end_ms),
    status: redactedString(value?.status),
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
    id: redactedString(record.id),
    status: redactedString(record.status),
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
    id: redactedString(record.id),
    type: redactedString(record.type),
    role: redactedString(record.role),
    status: redactedString(record.status),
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
    type: redactedString(record.type),
    code: redactedString(record.code),
    message: redactSecrets(boundedString(record.message)),
    param: redactedString(record.param),
    eventId: redactedString(record.event_id),
  };
}

function compactStatusDetails(
  value: ParsedProviderEvent | undefined,
): ProviderEventFields["statusDetails"] {
  const record = asRecord(value);

  if (record === undefined) {
    return undefined;
  }

  return { type: redactedString(record.type), reason: redactedString(record.reason) };
}

function boundedString<Value>(value: Value): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().replace(/\s+/g, " ");

  if (normalized.length === 0) {
    return undefined;
  }

  return normalized.length > maxStringLength
    ? `${normalized.slice(0, maxStringLength - 3)}...`
    : normalized;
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

/** A non-empty string, with anything that looks like an OpenAI key redacted. */
function redactedString<Value>(value: Value): string | undefined {
  return redactSecrets(asOptionalString(value));
}

function redactSecrets(value: string | undefined): string | undefined {
  return value
    ?.replace(/sk-[A-Za-z0-9_-]+/g, "sk-redacted")
    .replace(/ek_[A-Za-z0-9_-]+/g, "ek_redacted");
}
