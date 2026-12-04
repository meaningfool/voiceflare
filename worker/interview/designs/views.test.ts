import assert from "node:assert/strict";
import { test } from "vitest";
import { sample } from "./api/inputSamples.testing.ts";
import type { DesignEvent } from "./api/design.ts";
import { designHarness } from "./api/harness.testing.ts";
import { goodbyeDesign } from "./goodbye/design.ts";
import { originalDesign } from "./original/design.ts";
import { questionsDesign } from "./questions/design.ts";

function toolCall(name: string): DesignEvent {
  return {
    source: "driver",
    kind: "tool_call",
    callId: "call",
    name,
    outputId: "out",
    step: "",
  };
}

const finish = {
  name: "finish_interview",
  description: "Sample finish description.",
};

const next = {
  name: "next_question",
  description: "Sample next question description.",
};

test("D7 · each design's view gives the model its input's instructions and tool descriptions unchanged, with automatic replies", () => {
  const original = designHarness(originalDesign, sample("original-interview-input/v1"));
  const goodbye = designHarness(goodbyeDesign, sample("goodbye-interview-input/v1"));
  const questions = designHarness(questionsDesign, sample("questions-interview-input/v1"));
  const views = [original.view(), goodbye.view(), questions.view()];
  views.push(questions.on(toolCall("next_question")).view);

  assert.deepEqual(views, [
    {
      stepLabel: "interviewing",
      instructions: "Sample interviewing instructions.",
      tools: [finish],
      replyMode: "automatic",
    },
    {
      stepLabel: "interviewing",
      instructions: "Sample interviewing instructions.",
      tools: [finish],
      replyMode: "automatic",
    },
    {
      stepLabel: "question-1",
      instructions: "Sample first question instructions.",
      tools: [next, finish],
      replyMode: "automatic",
    },
    {
      stepLabel: "question-2",
      instructions: "Sample second question instructions.",
      tools: [next, finish],
      replyMode: "automatic",
    },
  ]);
});

test("D5 · Questions: finish_interview closes with the closing sentence from any question, not only the first", () => {
  const questions = designHarness(questionsDesign, sample("questions-interview-input/v1"));
  questions.on(toolCall("next_question"));

  assert.deepEqual(questions.on(toolCall("finish_interview")).proposal, {
    kind: "request",
    request: {
      kind: "close",
      farewell: { kind: "sentence", text: "Thank you. Goodbye." },
    },
  });
});
