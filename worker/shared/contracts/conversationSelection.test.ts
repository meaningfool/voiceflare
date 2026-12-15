import { Result } from "effect";
import { expect, it } from "vitest";
import {
  decodeConversationInputCheck,
  decodeConversationInputRefusal,
  missingCredentialsRefusal,
  providerLedRealtimeSelection,
} from "./conversationSelection.ts";

const agentInput = { contract: "provider-led-input/v1", nested: [1, "two", null] };
const executionSettings = { model: "any-model", nested: { voice: "any-voice" } };
const check = { selection: providerLedRealtimeSelection, agentInput, executionSettings };

it("decodes a catalog input check, keeping its input and settings opaque", () => {
  expect(decodeConversationInputCheck({ ...check, language: "fr" })).toEqual(
    Result.succeed({ ...check, language: "fr" }),
  );

  const inheritedExtra: unknown = Object.assign(Object.create({ extra: true }), {
    ...check,
    language: "en-US",
  });

  expect(decodeConversationInputCheck(inheritedExtra)).toStrictEqual(
    Result.succeed({ ...check, language: "en-US" }),
  );
});

it.each([
  { agentInput, executionSettings, language: "en" },
  { selection: providerLedRealtimeSelection, executionSettings, language: "en" },
  { ...check, selection: { conversation: { id: "provider-led" } }, language: "en" },
  { ...check, selection: { ...providerLedRealtimeSelection, extra: true }, language: "en" },
  { ...check, language: "en", extra: true },
  // An unreadable check is refused as one, whatever its settings and language.
  { agentInput, language: "english" },
  Object.assign(Object.create({ selection: providerLedRealtimeSelection }), {
    agentInput,
    executionSettings,
    language: "en",
  }),
])("refuses a missing, malformed, unknown or inherited check field: %j", (value) => {
  expect(decodeConversationInputCheck(value)).toEqual(
    Result.fail("invalid_conversation_input_check"),
  );
});

// A check names the Start's settings and language, as the Start does, and is refused as the Start
// is without them.
it.each([
  [
    { selection: providerLedRealtimeSelection, agentInput, language: "en" },
    "invalid_execution_settings",
  ],
  [{ selection: providerLedRealtimeSelection, agentInput }, "invalid_execution_settings"],
  [check, "invalid_language"],
  [{ ...check, language: "english" }, "invalid_language"],
  [{ ...check, language: "en_US" }, "invalid_language"],
  [{ ...check, language: 42 }, "invalid_language"],
])("refuses a check without its settings or its language tag: %j", (value, refusal) => {
  expect(decodeConversationInputCheck(value)).toEqual(Result.fail(refusal));
});

it("decodes Runtime's refusal of a check to its code", () => {
  for (const code of [
    "invalid_conversation_input",
    "conversation_selection_unavailable",
    "invalid_execution_settings",
    "invalid_language",
    "unsupported_language:de",
    "unsupported_language:fr-FR",
    "unsupported_voice:Manon:en",
    "unsupported_voice:Everly:en-US",
    missingCredentialsRefusal(["SONIOX_API_KEY"]),
    missingCredentialsRefusal(["OPENAI_API_KEY", "SONIOX_API_KEY"]),
  ])
    expect(decodeConversationInputRefusal({ error: code })).toBe(code);
});

it.each([
  {},
  { error: 42 },
  { error: "invalid_conversation_input_check" },
  { error: "invalid_conversation_input", extra: true },
  { error: "missing_credentials:" },
  { error: "missing_credentials:openai_api_key" },
  { error: "missing_credentials:OPENAI_API_KEY," },
  { error: "missing_credentials:OPENAI_API_KEY extra" },
  { error: "unsupported_language:" },
  { error: "unsupported_language:english" },
  { error: "unsupported_voice:Manon" },
  { error: "unsupported_voice::en" },
  { error: "unsupported_voice:Manon:" },
  Object.create({ error: "invalid_conversation_input" }),
])("refuses an unknown, malformed or inherited refusal: %j", (value) => {
  expect(() => decodeConversationInputRefusal(value)).toThrow();
});
