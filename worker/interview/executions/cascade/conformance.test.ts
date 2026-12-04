import { describe } from "vitest";
import { automaticReplyConformance } from "../../capabilities/automaticReply.testing.ts";
import { runConformance } from "../../capabilities/conformance.testing.ts";
import { heldReplyConformance } from "../../capabilities/heldReply.testing.ts";
import { toolCallsConformance } from "../../capabilities/toolCalls.testing.ts";
import { verbatimSentenceConformance } from "../../capabilities/verbatimSentence.testing.ts";
import { cascadeConformance } from "../../run/cascade.testing.ts";

describe("D25 · Cascade · automatic_reply · conformance", () => {
  runConformance(automaticReplyConformance, cascadeConformance);
});

describe("D25 · Cascade · held_reply · conformance", () => {
  runConformance(heldReplyConformance, cascadeConformance);
});

describe("D25 · Cascade · tool_calls · conformance", () => {
  runConformance(toolCallsConformance, cascadeConformance);
});

describe("D25 · Cascade · verbatim_sentence · conformance", () => {
  runConformance(verbatimSentenceConformance, cascadeConformance);
});
