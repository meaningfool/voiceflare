import assert from "node:assert/strict";
import { test } from "vitest";
import { sentenceDesign } from "../capabilities/designs.testing.ts";
import { designHarness } from "../designs/api/harness.testing.ts";
import {
  heldCheckDesign,
  lookupDesign,
  themesDesign,
} from "../designs/api/exampleDesigns.testing.ts";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { questionsDesign } from "../designs/questions/design.ts";
import { closingInstruction } from "../executions/realtime/closing.ts";
import { defaultRealtime } from "../executions/realtime/performer.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import { sample } from "../designs/api/inputSamples.testing.ts";
import { claim, repeated, summary, type Claims } from "./claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  onRealtime,
  openingWrites,
  recorded,
  releaseCommands,
  turnWrites,
  type OpenAiFake,
  type RealtimeSimulation,
} from "./realtime.testing.ts";
import { startRun } from "./start.ts";

const questions = () => onRealtime(questionsDesign, sample("questions-interview-input/v1"));

/** The Run goes live; the opening is asked for, spoken and played; the participant answers. */
function firstAnswer(sim: RealtimeSimulation, openai: OpenAiFake, answer = "<answer 1>"): void {
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn(answer);
  openai.settle();
}

/**
 * What creating the Run and `firstAnswer` send out on a design whose session replies on its own:
 * the call and the opening asked for, and nothing for the reply OpenAI starts at the answer's
 * end; their writes.
 */
function claimFirstAnswer(claims: Claims): void {
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes([...openingWrites, ...turnWrites]);
}

const backgroundInput = {
  steps: ["<step 1>", "<step 2>"],
  toolDescription: "<tool>",
  noteHeading: "<note>",
  fallbackMs: 5_000,
  timeLimitMs: 120_000,
  closingAllowanceMs: 10_000,
};

test("E0 · Realtime · the first view sets up the call; the opening is asked for once browser audio is ready and the call connected", () => {
  const sim = questions();
  const claims = claim(sim, label);
  assert.deepEqual(sim.commands(), [
    {
      driver: "call",
      op: "create",
      session: {
        instructions: "Sample first question instructions.",
        tools: [
          {
            type: "function",
            name: "next_question",
            description: "Sample next question description.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
          {
            type: "function",
            name: "finish_interview",
            description: "Sample finish description.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        turnDetection: {
          type: "semantic_vad",
          eagerness: "low",
          create_response: true,
          interrupt_response: false,
        },
      },
    },
  ]);
  claims.commands(["call create"]);
  claims.writes(["start"]);
  sim.raw({ type: "call.connected", callId: "call-1" });
  claims.commands([]);
  claims.writes(["execution_connected"]);
  sim.send({ source: "browser", kind: "browser_audio_ready" });

  claims.commands(["respond reply-1.3"]);
  claims.writes(["browser_audio_ready"]);
  assert.equal(sim.stored().lifecycle.phase, "live");
});

test("E1 · D17 · Realtime · next_question with speech beside it: the move wins, then the move procedure asks for the next question from its view", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  const reply = openai.latest();
  openai.speak(reply, ["<speech beside the move>"]);
  openai.call(reply, "next_question");
  claims.commands([
    "answer call-1",
    `cancel ${reply}`,
    `clear output clear.${reply}`,
    "update move-2.0: Sample second question instructions., held",
  ]);
  claims.writes(["output_words_produced", "tool_call"]);
  openai.settle();

  claims.commands([
    "respond move-2.3",
    "update move-2.5: Sample second question instructions., automatic",
  ]);
  // The cut reply's usage settles; the move's reply starts.
  claims.writes(repeated("usage_reported", 2));
  assert.deepEqual(openai.replies().at(-1), {
    instructions: "Sample second question instructions.",
    tools: ["next_question", "finish_interview"],
    unansweredCalls: 0,
  });
  // The cut reply stays in the Record under its own step, with the words it had.
  assert.deepEqual(sim.stored().record.transcript.at(-1), {
    role: "interviewer",
    outputId: reply,
    step: "question-1",
    text: "<speech beside the move>",
    cut: true,
  });
});

test("E2 · X9 · Realtime · Stop while a question is spoken: Ending at once with participant_stopped; the Design is not called", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<question 1, half>"]);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });

  assert.deepEqual(sim.passes().at(-1)?.report.stages, ["S3", "S4", "S5"]);
  claims.commands(["cancel resp-1", "clear output ending:stop_output#1", ...releaseCommands]);
  claims.writes(["stop"]);
  openai.settle();
  claims.commands([]);
  claims.writes(["usage_reported", ...repeated("ending_operation_outcome", 5)]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
  assert.deepEqual(sim.deliveries()[0]?.transcript, [
    {
      role: "interviewer",
      outputId: "reply-1",
      step: "question-1",
      text: "<question 1, half>",
      cut: true,
    },
  ]);
});

test("E2 · X9 · Realtime · Stop before OpenAI creates the reply asked for: the reply is cancelled when it is created, which settles Ending's cancel", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(releaseCommands);
  claims.writes(["stop"]);
  assert.deepEqual(
    sim.stored().lifecycle.attempts.map(({ operation, outputId }) => ({ operation, outputId })),
    [
      { operation: "cancel_reply", outputId: "reply-1" },
      { operation: "settle_last_answer", outputId: null },
      { operation: "discard_later_input", outputId: null },
      { operation: "release_session", outputId: null },
    ],
  );
  openai.settle();

  claims.commands(["cancel resp-1", "clear output clear.resp-1"]);
  // The reply's creation reports its usage; Ending's other operations settle before its cancel.
  claims.writes([
    "usage_reported",
    ...repeated("ending_operation_outcome", 3),
    "usage_reported",
    "ending_operation_outcome",
  ]);
  assert.equal(sim.stored().lifecycle.phase, "ended");
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
});

test("E2 · X9 · Realtime · Stop before OpenAI creates the reply asked for, and the call ends before it does: the call's end settles Ending's cancel, with no timeout warning", () => {
  const sim = questions();
  const claims = claim(sim, label);
  goLive(sim);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(releaseCommands);
  claims.writes(["stop"]);
  // OpenAI answers each of Ending's operations and never creates the reply.
  feed(
    sim,
    [{ type: "session.updated", session: { audio: { input: { turn_detection: null } } } }],
    recorded.providerError("ending:settle_last_answer#1", "input_audio_buffer_commit_empty"),
    recorded.inputCleared(),
    recorded.hungUp(),
  );

  assert.equal(sim.stored().lifecycle.phase, "ended");
  assert.deepEqual(
    sim.stored().lifecycle.attempts.map(({ operation, status }) => ({ operation, status })),
    [
      { operation: "cancel_reply", status: "done" },
      { operation: "settle_last_answer", status: "done" },
      { operation: "discard_later_input", status: "done" },
      { operation: "release_session", status: "done" },
    ],
  );
  claims.commands([]);
  claims.writes(repeated("ending_operation_outcome", 4));
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
});

test("E3 · D5 · D28 · Realtime · the time limit while a question is spoken: the question finishes, then the model repeats the closing sentence, filed under closing; the margin after it played, then the end", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  const reply = openai.latest();
  openai.speak(reply, ["<question, half>"]);
  sim.advance(60_000 - sim.now());
  // Input closes; the question being spoken is neither cancelled nor cleared.
  claims.commands(["update closing.0: -, input closed"]);
  // The browser reports its presence every 5 s; each report moves the presence deadline (D20).
  claims.writes([
    "output_words_produced",
    ...repeated("browser_presence_report", 11),
    "timer_fired:lifecycle:TimeLimit",
    "browser_presence_report",
  ]);
  assert.equal(sim.stored().lifecycle.end?.reason, "timebox_reached");
  openai.settle();
  // The closing sentence waits for the question to play to its end.
  claims.commands([]);
  openai.speak(reply, ["<question, end>"]);
  openai.finish(reply);
  sim.advance(3_000);
  claims.commands([]);
  openai.play(reply);
  claims.commands([`respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`]);
  claims.writes(["usage_reported", "output_ended"]);
  openai.settle();
  openai.reply(openai.latest(), ["Thank you. Goodbye."]);
  sim.advance(1_999);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "usage_reported",
    "output_ended",
    "output_played",
  ]);
  assert.equal(sim.stored().lifecycle.phase, "closing");
  sim.advance(1);
  openai.settle();

  claims.commands(releaseCommands);
  claims.writes(["timer_fired:lifecycle:MarginEnd", ...repeated("ending_operation_outcome", 3)]);
  claims.deliveries(summary, [{ outcome: "ended", endReason: "timebox_reached", warnings: [] }]);
  assert.deepEqual(sim.deliveries()[0]?.transcript.slice(-2), [
    {
      role: "interviewer",
      outputId: reply,
      step: "question-1",
      text: "<question, half><question, end>",
      cut: false,
    },
    {
      role: "interviewer",
      outputId: "run:closing",
      step: "closing",
      text: "Thank you. Goodbye.",
      cut: false,
    },
  ]);
});

test("E4 · Realtime · a held step with a completeness check: a task, a timer as fallback, ids from a counter, the timer cleared on the result", () => {
  const sim = onRealtime(heldCheckDesign, backgroundInput);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  sim.send({ source: "task", kind: "task_result", taskId: "check-1", result: "incomplete" });
  openai.turn("<answer 1, continued>");
  openai.settle();
  sim.send({ source: "task", kind: "task_result", taskId: "check-2", result: "complete" });
  openai.settle();
  assert.equal(openai.replies().length, 2);
  sim.advance(10_000);
  assert.equal(
    sim.passes().some((pass) => pass.report.event === "timer_fired:design"),
    false,
  );

  // No result this time: the fallback replies, and the late result is ignored.
  openai.reply(openai.latest(), ["<next>"]);
  openai.turn("<answer 2>");
  openai.settle();
  sim.advance(5_000);
  openai.settle();
  sim.send({ source: "task", kind: "task_result", taskId: "check-3", result: "complete" });
  openai.settle();

  // OpenAI never replied on its own: every reply was asked for in the held step.
  assert.deepEqual(
    sim
      .commands()
      .flatMap((command) =>
        command.driver === "side" && command.event.type === "response.create"
          ? [command.event.event_id]
          : [],
      ),
    ["reply-1.3", "reply-2.3", "reply-3.3"],
  );
  claims.tasks([
    { kind: "start", taskId: "check-1", taskKind: "completeness", input: "<answer 1>" },
    { kind: "cancel", taskId: "check-1" },
    { kind: "start", taskId: "check-2", taskKind: "completeness", input: "<answer 1, continued>" },
    { kind: "start", taskId: "check-3", taskKind: "completeness", input: "<answer 2>" },
  ]);
  claims.commands(["call create", "respond reply-1.3", "respond reply-2.3", "respond reply-3.3"]);
  // In a held step, a turn's input reports its usage once committed and once transcribed; each
  // reply asked for reports its own when created and when done, and its first words.
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "usage_reported",
    "output_ended",
    "participant_started_speaking",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    "participant_started_speaking",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    "usage_reported",
    ...repeated("browser_presence_report", 2),
    "output_words_produced",
    "usage_reported",
    "output_ended",
    "participant_started_speaking",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    "browser_presence_report",
    "usage_reported",
  ]);
});

test("E5 · Realtime · Original's finish_interview: closing with agent_requested_end, the reply plays out, the margin, the end", () => {
  const sim = onRealtime(originalDesign, sample("original-interview-input/v1"));
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  const reply = openai.latest();
  openai.speak(reply, ["<last words>"]);
  openai.call(reply, "finish_interview");
  claims.commands(["answer call-1", "update closing.0: -, input closed"]);
  claims.writes(["output_words_produced", "tool_call"]);
  assert.equal(sim.stored().lifecycle.finalOutput?.outputId, reply);
  openai.settle();
  openai.finish(reply);
  sim.advance(3_000);
  openai.play(reply);
  claims.commands([]);
  claims.writes(["usage_reported", "output_ended", "output_played"]);
  assert.equal(timerAt(sim.stored().lifecycle, "MarginEnd"), sim.now() + 2_000);
  sim.advance(2_000);
  openai.settle();

  claims.commands(releaseCommands);
  claims.writes(["timer_fired:lifecycle:MarginEnd", ...repeated("ending_operation_outcome", 3)]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "agent_requested_end", warnings: [] },
  ]);
  assert.deepEqual(sim.deliveries()[0]?.transcript.at(-1), {
    role: "interviewer",
    outputId: reply,
    step: "interviewing",
    text: "<last words>",
    cut: false,
  });
});

test("E6 · Realtime · a restart while live ends the Run; a fresh Performer carries out Ending through the stored handle", () => {
  const sim = onRealtime(goodbyeDesign, sample("goodbye-interview-input/v1"));
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  const reply = openai.latest();
  openai.speak(reply, ["<reply, half>"]);
  // The restarted Runtime does not open the side connection again, as package 7's does not.
  openai.loseSide();
  sim.restart();
  claims.commands(releaseCommands);
  claims.writes(["output_words_produced", "restart"]);
  // What the lost session still sends means nothing to the fresh Performer: it sends nothing;
  // only the usage the reply's end reports is filed.
  openai.finish(reply);
  openai.play(reply);
  claims.commands([]);
  claims.writes(["usage_reported"]);
  openai.settle();

  // Settling the last answer and discarding later input reached no side connection: uncertain,
  // with nothing left to settle. The call is hung up; the side connection was open when the
  // Runtime restarted, so the events it carried meanwhile may be missing, and the restart while
  // live left the final input unsettled.
  claims.commands([]);
  claims.writes(repeated("ending_operation_outcome", 3));
  claims.deliveries(summary, [
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: ["provider_observation_gap", "final_input_may_be_incomplete"],
    },
  ]);
});

test("D20 · Realtime · a browser that stops reporting its presence ends the live Run with participant_disconnected fifteen seconds after its last report", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  sim.advance(10_000 - sim.now());
  claims.writes(repeated("browser_presence_report", 2));
  sim.presence(null);
  // The last report came at 10 s.
  sim.advance(14_999);
  claims.commands([]);
  claims.writes([]);
  assert.equal(sim.stored().lifecycle.phase, "live");
  sim.advance(1);
  openai.settle();

  // The reply OpenAI started at the answer's end is still being produced: Ending cancels it.
  claims.commands(["cancel resp-2", ...releaseCommands]);
  claims.writes([
    "timer_fired:lifecycle:PresenceGrace",
    "usage_reported",
    ...repeated("ending_operation_outcome", 4),
  ]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_disconnected", warnings: [] },
  ]);
});

test("E7 · Realtime · a design requiring verbatim_sentence, which Realtime does not offer, is refused at Start", () => {
  const started = startRun({
    design: sentenceDesign,
    execution: defaultRealtime,
    input: { steps: ["<step>"], toolDescription: "<tool>", sentence: "<sentence>" },
    now: 0,
  });

  assert.deepEqual(started, {
    kind: "refused",
    cause: "capabilities",
    missing: ["verbatim_sentence"],
  });
});

test("B1 · Realtime · a background lookup's result is folded into the view as a note, whatever the step by then, and reaches the session for the next reply", () => {
  const sim = onRealtime(lookupDesign, backgroundInput);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  claims.tasks([{ kind: "start", taskId: "lookup-1", taskKind: "lookup", input: "<answer 1>" }]);
  openai.call(openai.latest(), "next_question");
  openai.settle();
  openai.reply(openai.latest(), ["<question 2>"]);
  claims.commands([
    "answer call-1",
    "cancel resp-2",
    "clear output clear.resp-2",
    "update move-2.0: <step 2>, held",
    "respond move-2.3",
    "update move-2.5: <step 2>, automatic",
  ]);
  claims.writes([
    "tool_call",
    ...repeated("usage_reported", 2),
    "output_words_produced",
    "usage_reported",
    "output_ended",
  ]);
  sim.send({ source: "task", kind: "task_result", taskId: "lookup-1", result: "<found>" });
  claims.commands(["update view.1: <step 2>\n<note> <found>, automatic"]);
  claims.writes([]);
  openai.settle();
  openai.turn("<answer 2>");
  claims.commands([]);
  claims.writes(turnWrites);
  claims.tasks([{ kind: "start", taskId: "lookup-2", taskKind: "lookup", input: "<answer 2>" }]);

  assert.deepEqual(
    openai.replies().map(({ instructions }) => instructions),
    ["<step 1>", "<step 1>", "<step 2>", "<step 2>\n<note> <found>"],
  );
});

test("B2 · Realtime · a background theme tracker only updates the Design's state", () => {
  const sim = onRealtime(themesDesign, backgroundInput);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  claims.tasks([{ kind: "start", taskId: "themes-1", taskKind: "themes", input: "<answer 1>" }]);
  sim.send({ source: "task", kind: "task_result", taskId: "themes-1", result: ["<theme>"] });
  claims.commands([]);
  claims.writes([]);

  const harness = designHarness(themesDesign, backgroundInput);
  harness.on({
    source: "driver",
    kind: "participant_text_final",
    step: "interviewing",
    commitId: "item-1",
    text: "<answer 1>",
  });
  harness.on({ source: "task", kind: "task_result", taskId: "themes-1", result: ["<theme>"] });
  assert.deepEqual(harness.state(), { answers: 1, themes: ["<theme>"] });
});

test("B3 · X5 · Realtime · a task result arriving during the move procedure leaves it undisturbed; its restore brings the current view", () => {
  const sim = onRealtime(lookupDesign, backgroundInput);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  claims.tasks([{ kind: "start", taskId: "lookup-1", taskKind: "lookup", input: "<answer 1>" }]);
  openai.call(openai.latest(), "next_question");
  // The update is acknowledged and what was cut settles; the move asks for its reply.
  openai.answer();
  claims.commands([
    "answer call-1",
    "cancel resp-2",
    "clear output clear.resp-2",
    "update move-2.0: <step 2>, held",
    "respond move-2.3",
  ]);
  claims.writes(["tool_call", "usage_reported"]);
  sim.send({ source: "task", kind: "task_result", taskId: "lookup-1", result: "<found>" });
  claims.commands([]);
  claims.writes([]);
  openai.answer();
  openai.answer();

  claims.commands(["update move-2.5: <step 2>\n<note> <found>, automatic"]);
  claims.writes(["usage_reported"]);
  // The move's reply started from the view sent before the note; the next reply has it.
  openai.reply(openai.latest(), ["<question 2>"]);
  openai.turn("<answer 2>");
  claims.commands([]);
  claims.writes(["output_words_produced", "usage_reported", "output_ended", ...turnWrites]);

  claims.tasks([{ kind: "start", taskId: "lookup-2", taskKind: "lookup", input: "<answer 2>" }]);

  assert.deepEqual(
    openai.replies().map(({ instructions }) => instructions),
    ["<step 1>", "<step 1>", "<step 2>", "<step 2>\n<note> <found>"],
  );
});
