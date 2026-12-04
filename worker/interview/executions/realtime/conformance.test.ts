import { describe } from "vitest";
import { automaticReplyConformance } from "../../capabilities/automaticReply.testing.ts";
import { runConformance } from "../../capabilities/conformance.testing.ts";
import { heldReplyConformance } from "../../capabilities/heldReply.testing.ts";
import { toolCallsConformance } from "../../capabilities/toolCalls.testing.ts";
import { realtimeConformance } from "../../run/realtime.testing.ts";

describe("D25 · Realtime · automatic_reply · conformance", () => {
  runConformance(automaticReplyConformance, realtimeConformance);
});

describe("D25 · Realtime · held_reply · conformance", () => {
  runConformance(heldReplyConformance, realtimeConformance);
});

describe("D25 · Realtime · tool_calls · conformance", () => {
  runConformance(toolCallsConformance, realtimeConformance);
});
