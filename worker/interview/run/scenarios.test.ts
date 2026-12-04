import assert from "node:assert/strict";
import { test } from "vitest";
import { designHarness } from "../designs/api/harness.testing.ts";
import {
  heldCheckDesign,
  lookupDesign,
  themesDesign,
} from "../designs/api/exampleDesigns.testing.ts";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { questionsDesign } from "../designs/questions/design.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import {
  answerEnding,
  answerEndingWithoutSession,
  feed,
  goLive,
  label,
  onCascade,
  recorded,
  settleCommands,
  heldCommands,
  requests,
  sample,
  sampleWithClosingCap,
  type CascadeSimulation,
} from "./cascade.testing.ts";
import { claim, repeated, summary, type Claims } from "./claims.testing.ts";

const questions = () => onCascade(questionsDesign, sample("questions-interview-input/v1"));

/** The opening is spoken and has played; the participant answers. */
function firstAnswer(sim: CascadeSimulation, answer = "<answer 1>"): void {
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 1_000));
  sim.advance(1_000);
  feed(sim, recorded.participantTurn([answer]));
}

/**
 * What creating the Run and `firstAnswer` send out on a design that replies automatically: the
 * session, the opening's request, synthesis and end, the listening after it, the reply to the
 * answer; a write for each pass that changed the Lifecycle or the Record.
 */
function claimFirstAnswer(claims: Claims): void {
  claims.commands([
    "session open",
    "model respond out-1",
    "synthesize out-1: <question 1>",
    "finish out-1",
    "listen listening-1 after out-1",
    "model respond out-2",
  ]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "participant_words_heard",
    "participant_text_final",
  ]);
}

const backgroundInput = {
  steps: ["<step 1>", "<step 2>"],
  toolDescription: "<tool>",
  noteHeading: "<note>",
  fallbackMs: 5_000,
  timeLimitMs: 120_000,
  closingAllowanceMs: 10_000,
};

test("E0 · Cascade · the first view sets up the call; the opening speaks once browser audio is ready and the session connected", () => {
  const sim = questions();
  const claims = claim(sim, label);
  claims.commands(["session open"]);
  claims.writes(["start"]);
  feed(sim, recorded.connected("session-1"));
  claims.commands([]);
  claims.writes(["execution_connected"]);
  sim.send({ source: "browser", kind: "browser_audio_ready" });

  claims.commands(["model respond out-1"]);
  claims.writes(["browser_audio_ready"]);
  assert.deepEqual(requests(sim), [
    {
      responseId: "out-1",
      request: {
        history: [],
        instructions: "Sample first question instructions.",
        tools: [
          { name: "next_question", description: "Sample next question description." },
          { name: "finish_interview", description: "Sample finish description." },
        ],
        toolChoice: "auto",
      },
    },
  ]);
  assert.equal(sim.stored().lifecycle.phase, "live");
});

test("E1 · D17 · Cascade · next_question with speech beside it: the move wins", () => {
  const sim = questions();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<speech beside the move>"]).slice(0, 1));
  claims.commands(["synthesize out-2: <speech beside the move>"]);
  claims.writes(["usage_reported", "output_words_produced"]);
  feed(
    sim,
    recorded.modelReply("out-2", [], [{ callId: "call-1", name: "next_question" }]).slice(0, 1),
  );
  // The response runs on to its end for its usage; nothing more of it is heard.
  feed(sim, recorded.modelReply("out-2", ["<late words>"]));

  claims.commands(["output cancel out-2", "model respond out-3"]);
  claims.writes(["tool_call"]);
  // The next question is asked from its own view, without the speech that was cut.
  const asked = requests(sim).at(-1)?.request;
  assert.equal(asked?.instructions, "Sample second question instructions.");
  assert.deepEqual(asked?.history, [
    { role: "interviewer", text: "<question 1>" },
    { role: "participant", text: "<answer 1>" },
  ]);
  // The cut reply stays in the Record under its own step, with the text it had submitted.
  assert.deepEqual(sim.stored().record.transcript.at(-1), {
    role: "interviewer",
    outputId: "out-2",
    step: "question-1",
    text: "<speech beside the move>",
    cut: true,
  });
});

test("E2 · X9 · Cascade · Stop while a question is spoken: Ending at once with participant_stopped; the Design is not called", () => {
  const sim = questions();
  const claims = claim(sim, label);
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<question 1, half>"]).slice(0, 1));
  claims.commands(["session open", "model respond out-1", "synthesize out-1: <question 1, half>"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  const before = sim.commands().length;
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });

  assert.deepEqual(sim.passes().at(-1)?.report.stages, ["S3", "S4", "S5"]);
  claims.commands(["model cancel out-1", "output cancel out-1", ...settleCommands]);
  claims.writes(["stop"]);
  answerEnding(sim, before);
  claims.commands(heldCommands);
  claims.writes(repeated("ending_operation_outcome", 4));
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
  assert.deepEqual(sim.deliveries()[0]?.transcript, [
    {
      role: "interviewer",
      outputId: "out-1",
      step: "question-1",
      text: "<question 1, half>",
      cut: true,
    },
  ]);
});

test("E3 · D5 · D28 · Cascade · the time limit while a question is spoken: the question finishes, then the closing sentence through speech output, filed under closing, the margin after it played, then the end", () => {
  const sim = questions();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  const question = recorded.modelReply("out-2", ["<question, half>", "<question, end>"]);
  feed(sim, question.slice(0, 1));
  claims.commands(["synthesize out-2: <question, half>"]);
  claims.writes(["usage_reported", "output_words_produced"]);
  sim.advance(59_000);
  // Input closes; the question being spoken is neither cancelled nor cleared.
  claims.commands(["speech_input finalize"]);
  // The browser reports its presence every 5 s; each report moves the presence deadline (D20).
  claims.writes([
    ...repeated("browser_presence_report", 11),
    "timer_fired:lifecycle:TimeLimit",
    "browser_presence_report",
  ]);
  assert.deepEqual(sim.stored().lifecycle.end?.reason, "timebox_reached");
  const settled = sim.commands().length;
  feed(sim, recorded.finalized(), question.slice(1), recorded.delivered("out-2", 64_000));
  // The question's end is spoken, then the closing sentence after it.
  claims.commands([
    "synthesize out-2: <question, end>",
    "finish out-2",
    "synthesize run:closing: Thank you. Goodbye.",
    "finish run:closing",
  ]);
  claims.writes(["output_text_final"]);
  feed(sim, recorded.delivered("run:closing", 66_000));
  claims.writes(["usage_reported", "output_words_produced", "output_ended"]);
  sim.advance(6_000 + 1_999);
  claims.writes(["browser_presence_report", "output_played"]);
  assert.equal(sim.stored().lifecycle.phase, "closing");
  sim.advance(1);
  claims.commands(settleCommands);
  answerEnding(sim, settled);
  claims.commands(heldCommands);

  claims.writes(["timer_fired:lifecycle:MarginEnd", ...repeated("ending_operation_outcome", 3)]);
  claims.deliveries(summary, [{ outcome: "ended", endReason: "timebox_reached", warnings: [] }]);
  assert.deepEqual(sim.deliveries()[0]?.transcript.slice(-2), [
    {
      role: "interviewer",
      outputId: "out-2",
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

test("E3 · Cascade · a closing whose question in flight is not heard by the closing cutoff ends the Run there, with the reason kept and a warning; the input's maximum closing duration sets the cutoff", () => {
  const sim = onCascade(
    questionsDesign,
    sampleWithClosingCap("questions-interview-input/v1", 20_000),
  );

  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<question, half>"]).slice(0, 1));
  sim.advance(59_000);
  feed(sim, recorded.finalized(), [
    { driver: "output", type: "delivery_started", outputId: "out-2" },
  ]);
  claims.commands(["synthesize out-2: <question, half>", "speech_input finalize"]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    ...repeated("browser_presence_report", 11),
    "timer_fired:lifecycle:TimeLimit",
    "browser_presence_report",
  ]);
  const before = sim.commands().length;
  sim.advance(20_000);
  answerEnding(sim, before);

  assert.equal(
    sim.passes().find((pass) => pass.report.event === "timer_fired:lifecycle:ClosingCutoff")?.at,
    80_000,
  );
  // The question was still being produced, so the closing sentence never started; Ending
  // cancels the reply and stops what still plays.
  claims.commands([
    "model cancel out-2",
    "output cancel out-2",
    "output stop all",
    ...settleCommands,
    ...heldCommands,
  ]);
  claims.writes([
    ...repeated("browser_presence_report", 3),
    "timer_fired:lifecycle:ClosingCutoff",
    ...repeated("ending_operation_outcome", 5),
  ]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "timebox_reached", warnings: ["closing_cutoff_exhausted"] },
  ]);
});

test("E4 · Cascade · a held step with a completeness check: a task, a timer as fallback, ids from a counter, the timer cleared on the result", () => {
  const sim = onCascade(heldCheckDesign, backgroundInput);
  const claims = claim(sim, label);
  firstAnswer(sim);
  sim.send({ source: "task", kind: "task_result", taskId: "check-1", result: "incomplete" });
  feed(sim, recorded.participantTurn(["<answer 1, continued>"]));
  sim.send({ source: "task", kind: "task_result", taskId: "check-2", result: "complete" });
  assert.deepEqual(
    requests(sim).map(({ responseId }) => responseId),
    ["out-1", "out-2"],
  );
  sim.advance(10_000);
  assert.equal(
    sim.passes().some((pass) => pass.report.event === "timer_fired:design"),
    false,
  );

  // No result this time: the fallback replies, and the late result is ignored.
  feed(sim, recorded.modelReply("out-2", ["<next>"]), recorded.delivered("out-2", 12_000));
  sim.advance(1_000);
  feed(sim, recorded.participantTurn(["<answer 2>"]));
  sim.advance(5_000);
  sim.send({ source: "task", kind: "task_result", taskId: "check-3", result: "complete" });

  assert.deepEqual(
    requests(sim).map(({ responseId }) => responseId),
    ["out-1", "out-2", "out-3"],
  );
  claims.tasks([
    { kind: "start", taskId: "check-1", taskKind: "completeness", input: "<answer 1>" },
    { kind: "cancel", taskId: "check-1" },
    { kind: "start", taskId: "check-2", taskKind: "completeness", input: "<answer 1, continued>" },
    { kind: "start", taskId: "check-3", taskKind: "completeness", input: "<answer 2>" },
  ]);
  claims.commands([
    "session open",
    "model respond out-1",
    "synthesize out-1: <question 1>",
    "finish out-1",
    "listen listening-1 after out-1",
    "model respond out-2",
    "synthesize out-2: <next>",
    "finish out-2",
    "listen listening-2 after out-2",
    "model respond out-3",
  ]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "participant_words_heard",
    "participant_text_final",
    "participant_words_heard",
    "participant_text_final",
    ...repeated("browser_presence_report", 2),
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "participant_words_heard",
    "participant_text_final",
    "browser_presence_report",
  ]);
});

test("E5 · D26 · Cascade · Original's finish_interview: closing with agent_requested_end, the reply plays out at its PlaybackEnd timer, the margin, the end", () => {
  const sim = onCascade(originalDesign, sample("original-interview-input/v1"));
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  const before = sim.commands().length;
  feed(
    sim,
    recorded.modelReply(
      "out-2",
      ["<last words>"],
      [{ callId: "call-1", name: "finish_interview" }],
    ),
  );
  claims.commands(["synthesize out-2: <last words>", "speech_input finalize", "finish out-2"]);
  claims.writes(["usage_reported", "output_words_produced", "tool_call", "output_text_final"]);
  feed(sim, recorded.finalized(), recorded.delivered("out-2", 5_000));
  sim.advance(4_000);
  claims.writes(["output_played", "browser_presence_report"]);
  assert.equal(timerAt(sim.stored().lifecycle, "MarginEnd"), 7_000);
  sim.advance(2_000);
  claims.commands(settleCommands);
  answerEnding(sim, before);
  claims.commands(heldCommands);

  claims.writes(["timer_fired:lifecycle:MarginEnd", ...repeated("ending_operation_outcome", 3)]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "agent_requested_end", warnings: [] },
  ]);
  assert.deepEqual(sim.deliveries()[0]?.transcript.at(-1), {
    role: "interviewer",
    outputId: "out-2",
    step: "interviewing",
    text: "<last words>",
    cut: false,
  });
});

test("E6 · Cascade · a restart while live ends the Run; a fresh Performer carries out Ending through the stored handle", () => {
  const sim = onCascade(goodbyeDesign, sample("goodbye-interview-input/v1"));
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<reply, half>"]).slice(0, 1));
  claims.commands(["synthesize out-2: <reply, half>"]);
  claims.writes(["usage_reported", "output_words_produced"]);
  const before = sim.commands().length;
  sim.restart();
  claims.commands(settleCommands);
  claims.writes(["restart"]);
  // What the lost session still sends means nothing to the fresh Performer.
  feed(sim, recorded.modelReply("out-2", ["<more>"]));
  claims.commands([]);
  claims.writes([]);
  // The restarted Runtime holds no session: settling and discarding reach no provider and are
  // uncertain, with nothing known left to settle; the release finds nothing open. The restart
  // while live left the final input unsettled.
  answerEndingWithoutSession(sim, before);
  claims.commands(heldCommands);

  claims.writes(repeated("ending_operation_outcome", 3));
  claims.deliveries(summary, [
    { outcome: "failed", endReason: "runtime_failed", warnings: ["final_input_may_be_incomplete"] },
  ]);
});

test("D20 · Cascade · a browser that stops reporting its presence ends the live Run with participant_disconnected fifteen seconds after its last report", () => {
  const sim = questions();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<question 2>"]), recorded.delivered("out-2", 2_000));
  sim.advance(10_000 - sim.now());
  claims.commands([
    "synthesize out-2: <question 2>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    ...repeated("browser_presence_report", 2),
  ]);
  sim.presence(null);
  // The last report came at 10 s.
  sim.advance(14_999);
  claims.writes([]);
  assert.equal(sim.stored().lifecycle.phase, "live");
  sim.advance(1);
  claims.commands(settleCommands);
  claims.writes(["timer_fired:lifecycle:PresenceGrace"]);
  answerEnding(sim, 0);
  claims.commands(heldCommands);

  claims.writes(repeated("ending_operation_outcome", 3));
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_disconnected", warnings: [] },
  ]);
});

test("B1 · Cascade · a background lookup's result is folded into the view as a note, whatever the step by then", () => {
  const sim = onCascade(lookupDesign, backgroundInput);
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  claims.tasks([{ kind: "start", taskId: "lookup-1", taskKind: "lookup", input: "<answer 1>" }]);
  feed(
    sim,
    recorded.modelReply("out-2", ["<reply>"], [{ callId: "call-1", name: "next_question" }]),
  );
  claims.commands(["synthesize out-2: <reply>", "output cancel out-2", "model respond out-3"]);
  claims.writes(["usage_reported", "output_words_produced", "tool_call"]);
  sim.send({ source: "task", kind: "task_result", taskId: "lookup-1", result: "<found>" });
  claims.commands([]);
  claims.writes([]);
  feed(sim, recorded.modelReply("out-3", ["<question 2>"]), recorded.delivered("out-3", 3_000));
  sim.advance(2_000);
  feed(sim, recorded.participantTurn(["<answer 2>"]));
  claims.commands([
    "synthesize out-3: <question 2>",
    "finish out-3",
    "listen listening-2 after out-3",
    "model respond out-4",
  ]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "participant_words_heard",
    "participant_text_final",
  ]);
  claims.tasks([{ kind: "start", taskId: "lookup-2", taskKind: "lookup", input: "<answer 2>" }]);

  assert.deepEqual(
    requests(sim).map(({ responseId, request }) => ({
      responseId,
      instructions: request.instructions,
    })),
    [
      { responseId: "out-1", instructions: "<step 1>" },
      { responseId: "out-2", instructions: "<step 1>" },
      { responseId: "out-3", instructions: "<step 2>" },
      { responseId: "out-4", instructions: "<step 2>\n<note> <found>" },
    ],
  );
});

test("B2 · Cascade · a background theme tracker only updates the Design's state", () => {
  const sim = onCascade(themesDesign, backgroundInput);
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  claims.tasks([{ kind: "start", taskId: "themes-1", taskKind: "themes", input: "<answer 1>" }]);
  sim.send({ source: "task", kind: "task_result", taskId: "themes-1", result: ["<theme>"] });
  claims.commands([]);
  claims.writes([]);

  const harness = designHarness(themesDesign, backgroundInput);
  const viewBefore = harness.view();
  harness.on({
    source: "driver",
    kind: "participant_text_final",
    step: "interviewing",
    commitId: "commit-1",
    text: "<answer 1>",
  });

  const answered = harness.on({
    source: "task",
    kind: "task_result",
    taskId: "themes-1",
    result: ["<theme>"],
  });

  assert.deepEqual(answered, { proposal: { kind: "moves", moves: [] }, view: viewBefore });
  assert.deepEqual(harness.state(), { answers: 1, themes: ["<theme>"] });
});
