/**
 * What a record keeps of a code that may come from outside the Runtime (`diagnosticCode`): a
 * provider's code as it is, and nothing of free text a third party put in its place (#230).
 */
import { describe, expect, it } from "vitest";
import { diagnosticCode } from "./diagnosticPayload.ts";

describe("a code from outside the Runtime, as a record keeps it", () => {
  it.each([
    "invalid_request_error",
    "soniox_invalid_audio",
    "cerebras_http_429_queue_exceeded",
    "gemini_closed_1011",
    "provider_command:provider_command_send_failed",
    "models/gemini-4-live-001",
    "x".repeat(100),
  ])("a code's shape is kept as it is: %s", (code) => {
    expect(diagnosticCode(code)).toBe(code);
  });

  it.each([
    "the participant said this",
    "<openai's code>",
    "rate limit exceeded, retry later",
    "",
    "_leading_underscore",
    "line\nbreak",
    "x".repeat(101),
  ])("anything else is kept as `unrecognized`: %j", (text) => {
    expect(diagnosticCode(text)).toBe("unrecognized");
  });
});
