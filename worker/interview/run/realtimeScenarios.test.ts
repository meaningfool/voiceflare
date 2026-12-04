import assert from "node:assert/strict";
import { test } from "vitest";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { closingInstruction } from "../executions/realtime/closing.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import { sample } from "../designs/api/inputSamples.testing.ts";
import { claim, repeated, summary, type Claims } from "./claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  onRealtime,
  onSteps,
  openingWrites,
  recorded,
  releaseCommands,
  turnWrites,
  type OpenAiFake,
  type RealtimeSimulation,
} from "./realtime.testing.ts";

const stepped = () => onSteps();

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

test("E0 · Realtime · the first view sets up the call; the opening is asked for once browser audio is ready and the call connected", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  assert.deepEqual(sim.commands(), [
    {
      driver: "call",
      op: "create",
      session: {
        instructions: "<step 1>",
        tools: [
          {
            type: "function",
            name: "next_question",
            description: "<tool>",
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

test("E1 · Realtime · next_question with speech beside it: the speech plays out, nothing cut, then the move's reply asks for the next step from its view", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  claimFirstAnswer(claims);
  const reply = openai.latest();
  openai.speak(reply, ["<speech beside the move>"]);
  openai.call(reply, "next_question");
  claims.commands(["answer call-1"]);
  claims.writes(["output_words_produced", "tool_call"]);
  openai.finish(reply);
  // The move's reply waits for the speech beside it to play to its end.
  claims.commands([]);
  claims.writes(["usage_reported", "output_ended"]);
  openai.play(reply);
  openai.settle();

  claims.commands(["update reply-2.1: <step 2>, automatic", "respond reply-2.3"]);
  claims.writes(["usage_reported"]);
  assert.deepEqual(openai.replies().at(-1), {
    instructions: "<step 2>",
    tools: ["next_question"],
    unansweredCalls: 0,
  });
  // The reply beside the move stays in the Record under its own step, with all its words.
  assert.deepEqual(
    sim
      .stored()
      .record.transcript.find((entry) => entry.role === "interviewer" && entry.outputId === reply),
    {
      role: "interviewer",
      outputId: reply,
      step: "step-1",
      text: "<speech beside the move>",
      cut: false,
    },
  );
});

test("E2 · X9 · Realtime · Stop while a question is spoken: Ending at once with participant_stopped; the Design is not called", () => {
  const sim = stepped();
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
      step: "step-1",
      text: "<question 1, half>",
      cut: true,
    },
  ]);
});

test("E2 · X9 · Realtime · Stop before OpenAI creates the reply asked for: the reply is cancelled when it is created, which settles Ending's cancel", () => {
  const sim = stepped();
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
  const sim = stepped();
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
  const sim = stepped();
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
  claims.commands([`respond closing.5: ${closingInstruction}\n\n<farewell>`]);
  claims.writes(["usage_reported", "output_ended"]);
  openai.settle();
  openai.reply(openai.latest(), ["<farewell>"]);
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
      step: "step-1",
      text: "<question, half><question, end>",
      cut: false,
    },
    {
      role: "interviewer",
      outputId: "run:closing",
      step: "closing",
      text: "<farewell>",
      cut: false,
    },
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
  const sim = stepped();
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
