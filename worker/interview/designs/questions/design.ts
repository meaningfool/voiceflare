/**
 * Questions, as package 7 runs it (`worker/conversations/questionsInterview.ts`): each question
 * offers `next_question` and `finish_interview`, then the caller's closing sentence. The
 * interviewer speaks first. `next_question` moves to the next question and speaks it at once,
 * cutting the speech beside the call: the move wins (D17, #1022). On the last question it moves
 * nowhere and the reply carries on, as package 7 does. `finish_interview` and the time limit
 * close with the sentence, which plays once the interviewer's words in flight have finished: no
 * closing cuts them (D5, D6, #1227). The closing allowance is the input's maximum closing
 * duration. Its input contract accepts exactly what package 7's decoder accepts. It requires
 * automatic replies and tool calls; its closing sentence is the closing's farewell, which belongs
 * to the execution contract, so it needs no capability (D25).
 *
 * Piece: designs/questions
 * Implements: D4, D5, D6, D11, D17, D25, E1, E3
 * Plan: ../../../../docs/plans/runtime-target-design.md#the-design-api
 */
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { noTimers, propose, requestClose, Schema, type Design } from "../api/design.ts";

const text = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const duration = Schema.Int.check(Schema.isGreaterThan(0));

const questionsInput = Schema.Struct({
  contract: Schema.Literal("questions-interview-input/v1"),
  interviewingDurationMs: duration,
  maximumClosingDurationMs: duration,
  questions: Schema.Array(
    Schema.Struct({
      instructions: Schema.Struct({ kind: Schema.Literal("literal"), text }),
      toolDescriptions: Schema.Struct({ next_question: text, finish_interview: text }),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  goodbye: Schema.Struct({ closingSentence: text }),
});

export type QuestionsInput = typeof questionsInput.Type;

/** The question being asked, by its position in the input. */
type QuestionsState = Readonly<{ question: number }>;

const requires = [automaticReply, toolCalls] as const;

export const questionsDesign: Design<QuestionsState, QuestionsInput, typeof requires> = {
  name: "questions",
  input: { version: "questions-interview-input/v1", schema: questionsInput },
  declarations: {
    requires,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: (input) => input.interviewingDurationMs,
    closingAllowanceMs: (input) => input.maximumClosingDurationMs,
  },
  start: () => ({
    state: { question: 0 },
    opening: [{ kind: "speak", source: { kind: "model" }, inFlight: "finish" }],
  }),
  on: (state, event, input) => {
    const close = requestClose({ kind: "sentence", text: input.goodbye.closingSentence });

    if (event.kind === "time_limit") return { state, proposal: close };

    if (event.kind !== "tool_call") return { state, proposal: propose() };

    if (event.name === "finish_interview") return { state, proposal: close };

    if (event.name !== "next_question" || state.question + 1 >= input.questions.length)
      return { state, proposal: propose() };

    return {
      state: { question: state.question + 1 },
      proposal: propose({ kind: "speak", source: { kind: "model" }, inFlight: "cut" }),
    };
  },
  view: (state, input) => {
    const question = input.questions[state.question];

    if (question === undefined) throw new Error("no such question");

    return {
      stepLabel: `question-${String(state.question + 1)}`,
      instructions: question.instructions.text,
      tools: [
        { name: "next_question", description: question.toolDescriptions.next_question },
        { name: "finish_interview", description: question.toolDescriptions.finish_interview },
      ],
      replyMode: "automatic",
    };
  },
};
