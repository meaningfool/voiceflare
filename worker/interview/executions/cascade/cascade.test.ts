import assert from "node:assert/strict";
import { test } from "vitest";
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { heldReply } from "../../capabilities/heldReply.ts";
import { noTimers, propose, Schema, type Design } from "../../designs/api/design.ts";
import { fakeDesign } from "../../designs/api/fakeDesign.testing.ts";
import { toolViewsDesign, toolViewsInput } from "../../designs/api/toolViews.testing.ts";
import { goodbyeDesign } from "../../designs/goodbye/design.ts";
import { questionsDesign } from "../../designs/questions/design.ts";
import type { TranscriptEntry } from "../../record/record.ts";
import { fakeInput } from "../../run/scenario.testing.ts";
import {
  answerEnding,
  feed,
  goLive,
  label,
  onCascade,
  recorded,
  heldCommands,
  requests,
  settleCommands,
  sample,
  type CascadeSimulation,
} from "../../run/cascade.testing.ts";
import { claim, repeated, summary, type Claims } from "../../run/claims.testing.ts";

const goodbye = () => onCascade(goodbyeDesign, sample("goodbye-interview-input/v1"));
const questions = () => onCascade(questionsDesign, sample("questions-interview-input/v1"));

/** The same designs on a Run that allows interruption (D9). */
const interruptible = {
  goodbye: () => onCascade(goodbyeDesign, sample("goodbye-interview-input/v1"), "allowed"),
  questions: () => onCascade(questionsDesign, sample("questions-interview-input/v1"), "allowed"),
};

/** The opening is spoken and played; the participant can answer. */
function openingPlayed(sim: CascadeSimulation): void {
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<question>"]), recorded.delivered("out-1", 1_000));
  sim.advance(1_000);
}

/**
 * What creating the Run and `openingPlayed` send out: the session, the opening's request,
 * synthesis and end, the listening after it; a write for each pass that changed the Lifecycle or
 * the Record.
 */
function claimOpening(claims: Claims): void {
  claims.commands([
    "session open",
    "model respond out-1",
    "synthesize out-1: <question>",
    "finish out-1",
    "listen listening-1 after out-1",
  ]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
  ]);
}

/**
 * `claimOpening` on a Run that allows interruption: one listening opportunity opens as the Run
 * goes live, which the browser takes at once, and none after the opening (D9).
 */
function claimInterruptibleOpening(claims: Claims): void {
  claims.commands([
    "session open",
    "model respond out-1",
    "listen listening-1 after null",
    "synthesize out-1: <question>",
    "finish out-1",
  ]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
  ]);
}

/** The time limit at 60 s: the browser's presence reports every 5 s, the limit, one more report. */
const toTheTimeLimit = [
  ...repeated("browser_presence_report", 11),
  "timer_fired:lifecycle:TimeLimit",
  "browser_presence_report",
];

function eventsSince(sim: CascadeSimulation, count: number): readonly (string | null)[] {
  return sim
    .passes()
    .slice(count)
    .map((pass) => pass.report.event);
}

test("S1 · X7 · Cascade · final text until the end of turn is one commit: the turn ended, then its text, under the step current then", () => {
  const sim = questions();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  const before = sim.passes().length;
  // Soniox's final tokens carry their own spacing.
  feed(sim, recorded.participantTurn(["I liked", " the talks."]));
  // An end of turn with no text admits no turn, as in package 7.
  feed(sim, [{ driver: "speech_input", type: "turn_ended" }]);

  // The first words heard take the commit's place; the end of turn commits them.
  assert.deepEqual(eventsSince(sim, before), [
    "participant_started_speaking",
    "participant_words_heard",
    null,
    "participant_turn_ended",
    "participant_text_final",
    null,
  ]);
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
  assert.deepEqual(sim.stored().record.transcript.at(-1), {
    role: "participant",
    commitId: "commit-1",
    step: "question-1",
    text: "I liked the talks.",
    ignored: false,
  });
});

test("X7 · Cascade · an answer the closing settles is committed then and filed before the closing sentence", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  feed(sim, recorded.participantSpeech(["The talks were"]));
  sim.advance(59_000);
  claims.commands(["speech_input finalize"]);
  claims.writes(["participant_words_heard", ...toTheTimeLimit]);
  feed(sim, recorded.finalized([" clear"]), recorded.delivered("run:closing", 64_000));
  claims.commands(["synthesize run:closing: Thank you. Goodbye.", "finish run:closing"]);
  claims.writes([
    "participant_text_final",
    "usage_reported",
    "output_words_produced",
    "output_ended",
  ]);

  assert.deepEqual(
    sim.stored().record.transcript.map(({ role, text }) => ({ role, text })),
    [
      { role: "interviewer", text: "<question>" },
      { role: "participant", text: "The talks were clear" },
      { role: "interviewer", text: "Thank you. Goodbye." },
    ],
  );
});

test("R2 · Cascade · a finalization that settles words is three events, each with its own effects in its own pass: the farewell goes out in the acknowledgement's pass", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  feed(sim, recorded.participantSpeech(["The talks were"]));
  sim.advance(59_000);
  claims.commands(["speech_input finalize"]);
  claims.writes(["participant_words_heard", ...toTheTimeLimit]);
  const before = sim.passes().length;
  feed(sim, recorded.finalized(["clear"]));

  assert.deepEqual(
    sim
      .passes()
      .slice(before)
      .map(({ report, commands }) => ({ event: report.event, commands: commands.length })),
    [
      { event: null, commands: 0 },
      { event: "participant_turn_ended", commands: 0 },
      { event: "participant_text_final", commands: 0 },
      { event: "acknowledgement", commands: 2 },
    ],
  );
  assert.deepEqual(sim.passes().at(-1)?.commands.map(label), [
    "synthesize run:closing: Thank you. Goodbye.",
    "finish run:closing",
  ]);
  claims.commands(["synthesize run:closing: Thank you. Goodbye.", "finish run:closing"]);
  claims.writes(["participant_text_final"]);
});

test("S1 · S4 · Cascade · output stages: requested when Carry out asks, started when the model starts answering, ended when its end was delivered, played when its audio finished, cut when stopped before", () => {
  // Interruption is allowed, so speech over the interviewer cuts it (X3).
  const sim = interruptible.goodbye();
  const claims = claim(sim, label);

  const stages = () =>
    sim
      .run()
      .memory.performer?.playback.outputs.map(({ outputId, stage }) => ({ outputId, stage }));

  goLive(sim);
  const requested = stages();
  feed(sim, recorded.modelReply("out-1", ["<question>"]).slice(0, 1));
  const started = stages();
  feed(sim, recorded.modelReply("out-1", []), recorded.delivered("out-1", 1_000));
  const ended = stages();
  sim.advance(1_000);
  const played = stages();
  claimInterruptibleOpening(claims);
  feed(sim, recorded.participantTurn(["<answer>"]));
  feed(sim, recorded.modelReply("out-2", ["<reply>"]).slice(0, 1));
  feed(sim, recorded.participantSpeech([]));
  const cut = stages();
  claims.commands([
    "model respond out-2",
    "listen listening-2 after null",
    "synthesize out-2: <reply>",
    "model cancel out-2",
    "output cancel out-2",
  ]);
  claims.writes([
    "participant_words_heard",
    "participant_text_final",
    "usage_reported",
    "output_words_produced",
    "participant_started_speaking",
  ]);

  assert.deepEqual(
    { requested, started, ended, played, cut },
    {
      requested: [{ outputId: "out-1", stage: "requested" }],
      started: [{ outputId: "out-1", stage: "started" }],
      ended: [{ outputId: "out-1", stage: "ended" }],
      played: [{ outputId: "out-1", stage: "played" }],
      cut: [
        { outputId: "out-1", stage: "played" },
        { outputId: "out-2", stage: "cut" },
      ],
    },
  );
});

const automatic = [automaticReply] as const;

type Steps = Readonly<{ steps: readonly string[] }>;

/** A design whose instructions change with each turn: the step a turn ends in, and the next. */
const perTurn: Design<number, Steps, typeof automatic> = {
  name: "per-turn",
  input: {
    version: "per-turn/test",
    schema: Schema.Struct({ steps: Schema.Array(Schema.String) }),
  },
  declarations: {
    requires: automatic,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: () => 60_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({ state: 0, opening: [] }),
  on: (turns, event) => ({
    state: event.kind === "participant_turn_ended" ? turns + 1 : turns,
    proposal: propose(),
  }),
  view: (turns, input) => ({
    stepLabel: `turn-${String(turns)}`,
    instructions: input.steps[turns] ?? "<after>",
    replyMode: "automatic",
  }),
};

const held = [heldReply] as const;

/** The same design in held steps. */
const heldPerTurn: Design<number, Steps, typeof held> = {
  ...perTurn,
  declarations: { ...perTurn.declarations, requires: held },
  view: (turns, input) => ({ ...perTurn.view(turns, input), replyMode: "held" }),
};

test("X1 · D8 · Cascade · an automatic reply starts in the turn-end pass from the view as it stood before; the Design's change applies from the next request", () => {
  const sim = onCascade(perTurn, {
    steps: ["<before turn 1>", "<after turn 1>", "<after turn 2>"],
  });

  const claims = claim(sim, label);
  goLive(sim);
  feed(sim, recorded.participantTurn(["<answer 1>"]));
  // The design has no opening: the first reply answers the first turn.
  claims.commands(["session open", "model respond out-1"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "participant_words_heard",
    "participant_text_final",
  ]);
  assert.deepEqual(
    requests(sim).map(({ responseId, request }) => ({
      responseId,
      instructions: request.instructions,
    })),
    [{ responseId: "out-1", instructions: "<before turn 1>" }],
  );
  feed(sim, recorded.modelReply("out-1", ["<reply 1>"]), recorded.delivered("out-1", 1_000));
  sim.advance(1_000);
  feed(sim, recorded.participantTurn(["<answer 2>"]));

  claims.commands([
    "synthesize out-1: <reply 1>",
    "finish out-1",
    "listen listening-1 after out-1",
    "model respond out-2",
  ]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "participant_words_heard",
    "participant_text_final",
  ]);
  assert.deepEqual(requests(sim).at(-1)?.request.instructions, "<after turn 1>");
});

test("X2 · Cascade · no reply starts unless Carry out asks: not while starting, not in a held step, and a cut reply's late text never reaches synthesis", () => {
  const starting = goodbye();
  const startingClaims = claim(starting, label);
  feed(starting, recorded.connected("session-1"), recorded.participantTurn(["<early words>"]));
  // The early words are filed; nothing is asked for.
  startingClaims.commands(["session open"]);
  startingClaims.writes([
    "start",
    "execution_connected",
    "participant_words_heard",
    "participant_text_final",
  ]);

  const inHeldStep = onCascade(heldPerTurn, { steps: ["<held>"] });
  const heldClaims = claim(inHeldStep, label);
  goLive(inHeldStep);
  feed(inHeldStep, recorded.participantTurn(["<answer>"]));
  heldClaims.commands(["session open"]);
  heldClaims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "participant_words_heard",
    "participant_text_final",
  ]);

  // Interruption is allowed, so speech over the interviewer cuts it (X3).
  const cut = interruptible.questions();
  const cutClaims = claim(cut, label);
  goLive(cut);
  feed(cut, recorded.modelReply("out-1", ["<first words>"]).slice(0, 1));
  feed(cut, recorded.participantSpeech([]));
  cutClaims.commands([
    "session open",
    "model respond out-1",
    "listen listening-1 after null",
    "synthesize out-1: <first words>",
    "model cancel out-1",
    "output cancel out-1",
  ]);
  cutClaims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "participant_started_speaking",
  ]);
  feed(cut, recorded.modelReply("out-1", ["<late words>"]));
  cutClaims.commands([]);
  cutClaims.writes([]);
});

test("X2 · Cascade · a turn that ends while a procedure runs starts no reply: the procedure goes on to its end", () => {
  const sim = speaksOnResult();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  feed(sim, recorded.participantTurn(["<answer>"]));
  feed(sim, recorded.modelReply("out-2", ["<reply>"]), recorded.delivered("out-2", 3_000));
  sim.advance(3_000 - sim.now());
  claims.commands([
    "model respond out-2",
    "synthesize out-2: <reply>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  claims.writes([
    "participant_words_heard",
    "participant_text_final",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
  ]);
  claims.tasks([{ kind: "start", taskId: "check-1", taskKind: "check", input: "commit-1" }]);
  // While the participant speaks again, the task's result says a sentence: its procedure runs.
  feed(sim, recorded.participantSpeech(["<second answer>"]));
  sim.send({ source: "task", kind: "task_result", taskId: "check-1", result: null });
  claims.commands(["synthesize out-3: <on result>", "finish out-3"]);
  claims.writes(["participant_words_heard"]);
  feed(sim, [{ driver: "speech_input", type: "turn_ended" }]);
  claims.commands([]);
  claims.writes(["participant_text_final"]);
  claims.tasks([{ kind: "start", taskId: "check-2", taskKind: "check", input: "commit-2" }]);

  feed(sim, recorded.delivered("out-3", sim.now() + 1_000));
  sim.advance(10_000);
  claims.commands(["listen listening-3 after out-3"]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "output_ended",
    ...repeated("browser_presence_report", 2),
  ]);
  assert.equal(sim.stored().lifecycle.phase, "live");
  assert.deepEqual(
    requests(sim).map(({ responseId }) => responseId),
    ["out-1", "out-2"],
  );
});

test("X3 · D9 · R10 · Cascade · with interruption allowed, the participant speaking over the interviewer cuts the output, whatever the design; in closing nothing is cut", () => {
  const cuts = [interruptible.goodbye(), interruptible.questions()].map((sim) => {
    const claims = claim(sim, label);
    goLive(sim);
    feed(sim, recorded.modelReply("out-1", ["<words so far>"]).slice(0, 1));
    claims.commands([
      "session open",
      "model respond out-1",
      "listen listening-1 after null",
      "synthesize out-1: <words so far>",
    ]);
    claims.writes([
      "start",
      "execution_connected",
      "browser_audio_ready",
      "usage_reported",
      "output_words_produced",
    ]);
    feed(sim, recorded.participantSpeech([]));
    claims.commands(["model cancel out-1", "output cancel out-1"]);
    claims.writes(["participant_started_speaking"]);

    return sim.stored().record.transcript.at(-1);
  });

  const expected = {
    role: "interviewer",
    outputId: "out-1",
    step: "",
    text: "<words so far>",
    cut: true,
  };

  assert.deepEqual(cuts, [
    { ...expected, step: "interviewing" },
    { ...expected, step: "question-1" },
  ]);

  // Delivered and still playing in the browser: it is stopped there.
  const playing = interruptible.goodbye();
  const playingClaims = claim(playing, label);
  goLive(playing);
  feed(playing, recorded.modelReply("out-1", ["<question>"]), recorded.delivered("out-1", 5_000));
  claimInterruptibleOpening(playingClaims);
  feed(playing, recorded.participantSpeech([]));
  playingClaims.commands(["output stop out-1"]);
  playingClaims.writes(["participant_started_speaking"]);

  // In closing, input is closed: the farewell plays on.
  const closing = interruptible.goodbye();
  const closingClaims = claim(closing, label);
  openingPlayed(closing);
  claimInterruptibleOpening(closingClaims);
  closing.advance(59_000);
  feed(closing, recorded.finalized());
  closingClaims.commands([
    "speech_input finalize",
    "synthesize run:closing: Thank you. Goodbye.",
    "finish run:closing",
  ]);
  closingClaims.writes(toTheTimeLimit);
  feed(closing, recorded.participantSpeech(["<over the farewell>"]));
  closingClaims.commands([]);
  closingClaims.writes([]);
});

/** The passes of a participant commit's two events, and whether the Design heard each. */
function commitPasses(sim: CascadeSimulation, since: number) {
  return sim
    .passes()
    .slice(since)
    .flatMap((pass) =>
      pass.report.event === "participant_turn_ended" ||
      pass.report.event === "participant_text_final"
        ? [{ event: pass.report.event, design: pass.report.stages.includes("S2") }]
        : [],
    );
}

/** A Record entry by what tells it apart: an output and whether it was cut, or a commit and whether it was ignored. */
function entrySummary(entry: TranscriptEntry) {
  return entry.role === "participant"
    ? { commitId: entry.commitId, text: entry.text, ignored: entry.ignored }
    : { outputId: entry.outputId, text: entry.text, cut: entry.cut };
}

function labelsSince(sim: CascadeSimulation, count: number): readonly string[] {
  return sim.commands().slice(count).map(label);
}

test("D9 · X3 · Cascade · interruption not allowed, the default: speech still heard over the interviewer cuts nothing, its commit reaches no Design and starts no reply, the model's history never carries it, and the Record keeps the words marked ignored", () => {
  const sim = goodbye();
  openingPlayed(sim);
  feed(sim, recorded.participantTurn(["<answer>"]));
  // The reply starts: the model streams its first words.
  feed(sim, recorded.modelReply("out-2", ["<reply>"]).slice(0, 1));
  const commands = sim.commands().length;
  const passes = sim.passes().length;

  // Words that still reach speech input while the reply is being produced.
  feed(sim, recorded.participantTurn(["<leaked words>"]));
  assert.deepEqual(labelsSince(sim, commands), []);
  assert.deepEqual(commitPasses(sim, passes), [
    { event: "participant_turn_ended", design: false },
    { event: "participant_text_final", design: false },
  ]);

  // The reply plays to its end, and the listening after it is the participant's next turn.
  feed(sim, recorded.modelReply("out-2", []), recorded.delivered("out-2", sim.now() + 1_000));
  assert.deepEqual(labelsSince(sim, commands), ["finish out-2", "listen listening-2 after out-2"]);
  sim.advance(1_000);
  feed(sim, recorded.participantTurn(["<next answer>"]));
  assert.deepEqual(labelsSince(sim, commands).at(-1), "model respond out-3");
  assert.deepEqual(requests(sim).at(-1)?.request.history, [
    { role: "interviewer", text: "<question>" },
    { role: "participant", text: "<answer>" },
    { role: "interviewer", text: "<reply>" },
    { role: "participant", text: "<next answer>" },
  ]);
  assert.deepEqual(sim.stored().record.transcript.map(entrySummary), [
    { outputId: "out-1", text: "<question>", cut: false },
    { commitId: "commit-1", text: "<answer>", ignored: false },
    { commitId: "commit-2", text: "<leaked words>", ignored: true },
    { outputId: "out-2", text: "<reply>", cut: false },
    { commitId: "commit-3", text: "<next answer>", ignored: false },
  ]);
});

test("D9 · Cascade · interruption not allowed: an ignored turn heard while the delivered reply still plays closes its opportunity, and listening opens again after that reply, so the participant can still answer", () => {
  const sim = goodbye();
  openingPlayed(sim);
  feed(sim, recorded.participantTurn(["<answer>"]));
  // The reply is delivered and still plays: the browser was offered listening after it.
  feed(
    sim,
    recorded.modelReply("out-2", ["<reply>"]),
    recorded.delivered("out-2", sim.now() + 5_000),
  );
  const commands = sim.commands().length;
  assert.deepEqual(labelsSince(sim, commands - 2), [
    "finish out-2",
    "listen listening-2 after out-2",
  ]);

  // Words reach speech input before the reply finished playing, and end a turn.
  feed(sim, recorded.participantTurn(["<leaked words>"]));
  assert.deepEqual(labelsSince(sim, commands), ["listen listening-3 after out-2"]);
  sim.advance(5_000);
  feed(sim, recorded.participantTurn(["<next answer>"]));
  assert.deepEqual(labelsSince(sim, commands).at(-1), "model respond out-3");
  assert.deepEqual(sim.stored().record.transcript.map(entrySummary).slice(-2), [
    { commitId: "commit-2", text: "<leaked words>", ignored: true },
    { commitId: "commit-3", text: "<next answer>", ignored: false },
  ]);
});

test("D9 · X3 · Cascade · interruption allowed: listening stays open while the interviewer speaks, which the browser takes at once; speech over the interviewer cuts it, and the commit is a normal turn the next reply answers", () => {
  const sim = interruptible.goodbye();
  goLive(sim);
  // The opportunity opens with the opening, and follows no output.
  assert.deepEqual(labelsSince(sim, 0), [
    "session open",
    "model respond out-1",
    "listen listening-1 after null",
  ]);
  feed(sim, recorded.modelReply("out-1", ["<question>"]).slice(0, 1));
  const commands = sim.commands().length;
  const passes = sim.passes().length;

  feed(sim, recorded.participantTurn(["<words over the question>"]));
  assert.deepEqual(labelsSince(sim, commands), [
    "model cancel out-1",
    "output cancel out-1",
    "model respond out-2",
    "listen listening-2 after null",
  ]);
  assert.deepEqual(commitPasses(sim, passes), [
    { event: "participant_turn_ended", design: true },
    { event: "participant_text_final", design: true },
  ]);
  assert.deepEqual(requests(sim).at(-1)?.request.history, [
    { role: "participant", text: "<words over the question>" },
  ]);
  assert.deepEqual(sim.stored().record.transcript.map(entrySummary), [
    { outputId: "out-1", text: "<question>", cut: true },
    { commitId: "commit-1", text: "<words over the question>", ignored: false },
  ]);
});

test("X4 · Cascade · a call not offered, or from a cut output, is recorded and never heard; requests carry text turns only, with no call to answer", () => {
  const sim = questions();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  feed(sim, recorded.participantTurn(["<answer>"]));
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
  feed(sim, recorded.modelReply("out-2", ["<speech>"], [{ callId: "call-1", name: "lookup" }]));
  claims.commands(["synthesize out-2: <speech>", "finish out-2"]);
  claims.writes(["usage_reported", "output_words_produced", "tool_call", "output_text_final"]);
  feed(
    sim,
    recorded.modelReply("out-2", [], [{ callId: "call-2", name: "next_question" }]).slice(0, 1),
  );
  // The model's answer had ended: the move cuts only what speech output still holds.
  claims.commands(["output cancel out-2", "model respond out-3"]);
  claims.writes(["tool_call"]);
  // out-2 was cut by the move; a call it still reports is recorded only.
  const before = sim.passes().length;
  feed(
    sim,
    recorded.modelReply("out-2", [], [{ callId: "call-3", name: "next_question" }]).slice(0, 1),
  );

  assert.deepEqual(sim.passes().at(before)?.report.stages, ["S1", "S4", "S5"]);
  claims.commands([]);
  claims.writes(["tool_call"]);
  assert.deepEqual(
    sim
      .stored()
      .record.toolCalls.map(({ callId, disposition, step }) => ({ callId, disposition, step })),
    [
      { callId: "call-1", disposition: "not_offered", step: "question-1" },
      { callId: "call-2", disposition: "to_design", step: "question-1" },
      { callId: "call-3", disposition: "cut_output", step: "question-1" },
    ],
  );
  // Cascade's requests are stateless text turns: no call ever reaches the provider unanswered.
  assert.deepEqual(
    requests(sim).map(({ request }) => request.history.map(({ role }) => role)),
    [[], ["interviewer", "participant"], ["interviewer", "participant"]],
  );
});

test("X4 · Cascade · a call is checked against the view its reply started from, not the current view", () => {
  const sim = onCascade(toolViewsDesign, toolViewsInput);
  const claims = claim(sim, label);
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<question>"]).slice(0, 1));
  claims.commands(["session open", "model respond out-1", "synthesize out-1: <question>"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  claims.tasks([{ kind: "start", taskId: "move-1", taskKind: "move_on", input: null }]);
  // The view moves to step 2, which offers finish_interview instead of next_question.
  sim.send({ source: "task", kind: "task_result", taskId: "move-1", result: null });
  claims.commands([]);
  claims.writes([]);
  feed(
    sim,
    recorded
      .modelReply(
        "out-1",
        [],
        [
          { callId: "call-1", name: "next_question" },
          { callId: "call-2", name: "finish_interview" },
        ],
      )
      .slice(0, 2),
  );

  assert.deepEqual(
    sim.stored().record.toolCalls.map(({ name, disposition }) => ({ name, disposition })),
    [
      { name: "next_question", disposition: "to_design" },
      { name: "finish_interview", disposition: "not_offered" },
    ],
  );
  claims.commands([]);
  claims.writes(repeated("tool_call", 2));
});

/** The fake design, which also says a sentence, letting the output finish, on a task's result. */
function speaksOnResult() {
  const base = fakeDesign({ taskOnTurn: true });

  const design: typeof base = {
    ...base,
    on: (state, event, input) =>
      event.kind === "task_result"
        ? {
            state,
            proposal: propose({
              kind: "speak",
              source: { kind: "sentence", text: "<on result>" },
              inFlight: "finish",
            }),
          }
        : base.on(state, event, input),
  };

  return onCascade(design, fakeInput());
}

test("X5 · D13 · Cascade · one procedure at a time: a speak that lets the output finish waits for its end, one that cuts pre-empts at once, each request built from the view current then", () => {
  const sim = speaksOnResult();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  feed(sim, recorded.participantTurn(["<answer>"]), recorded.modelReply("out-2", ["<reply>"]));
  claims.commands(["model respond out-2", "synthesize out-2: <reply>", "finish out-2"]);
  claims.writes([
    "participant_words_heard",
    "participant_text_final",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
  ]);
  claims.tasks([{ kind: "start", taskId: "check-1", taskKind: "check", input: "commit-1" }]);
  sim.send({ source: "task", kind: "task_result", taskId: "check-1", result: null });
  claims.commands([]);
  claims.writes([]);
  feed(sim, recorded.delivered("out-2", 3_000));
  claims.commands(["synthesize out-3: <on result>", "finish out-3"]);
  // The reply's text was filed when its model completed it: its end changes nothing stored.
  claims.writes([]);

  // out-2 was delivered and is still playing when its next_question call is reported: the move
  // cuts both outputs at once and asks the model with the new step's view.
  feed(
    sim,
    recorded.modelReply("out-2", [], [{ callId: "call-1", name: "next_question" }]).slice(0, 1),
  );
  claims.commands(["output stop out-2", "output cancel out-3", "model respond out-4"]);
  claims.writes(["tool_call"]);
  assert.equal(requests(sim).at(-1)?.request.instructions, "<step 2>");
});

test("X6 · R7 · D5 · Cascade · requests carry the view as declared and the history; the closing settles the last answer, lets the reply finish, then speaks the farewell through speech output with no model request", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  openingPlayed(sim);
  claimOpening(claims);
  feed(sim, recorded.participantTurn(["<answer>"]));
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
  feed(
    sim,
    recorded.modelReply("out-2", ["<thanks>"], [{ callId: "call-1", name: "finish_interview" }]),
  );
  // The closing cuts nothing: the reply that called finish_interview is spoken to its end (D5).
  claims.commands(["synthesize out-2: <thanks>", "speech_input finalize", "finish out-2"]);
  claims.writes(["usage_reported", "output_words_produced", "tool_call", "output_text_final"]);
  feed(sim, recorded.finalized());
  // The farewell waits for the reply's end to be delivered.
  claims.commands([]);
  feed(sim, recorded.delivered("out-2", 5_000));
  claims.commands(["synthesize run:closing: Thank you. Goodbye.", "finish run:closing"]);
  claims.writes([]);

  assert.deepEqual(requests(sim).at(-1)?.request, {
    history: [
      { role: "interviewer", text: "<question>" },
      { role: "participant", text: "<answer>" },
    ],
    instructions: "Sample interviewing instructions.",
    tools: [{ name: "finish_interview", description: "Sample finish description." }],
    toolChoice: "auto",
  });
  assert.equal(requests(sim).length, 2);
});

test("X8 · D26 · Cascade · a Wait timer's expiry is a provider failure: a model that never starts answering fails the Run", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  goLive(sim);
  claims.commands(["session open", "model respond out-1"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  sim.advance(14_999);
  claims.writes(repeated("browser_presence_report", 2));
  assert.equal(sim.stored().lifecycle.phase, "live");
  sim.advance(1);
  claims.commands(["model cancel out-1", "output cancel out-1", ...settleCommands]);
  claims.writes(["provider_failure"]);

  assert.equal(sim.passes().find((pass) => pass.report.event === "provider_failure")?.at, 15_000);
  assert.deepEqual(sim.stored().lifecycle.end, {
    reason: "runtime_failed",
    outcome: "failed",
    cause: "failure: provider_failure: answer_timeout",
    interrupted: true,
  });
});

test("R9 · S4 · Cascade · commands go out only from Carry out; in Ending input closes, nothing new starts and each operation is its commands, the discard and the release held until the last answer settled", () => {
  const sim = questions();
  const claims = claim(sim, label);
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<words>"]).slice(0, 1));
  claims.commands(["session open", "model respond out-1", "synthesize out-1: <words>"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  const before = sim.commands().length;
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(["model cancel out-1", "output cancel out-1", ...settleCommands]);
  claims.writes(["stop"]);
  // Nothing the drivers answer before the settlement releases the session.
  feed(sim, recorded.cleared("out-1"));
  claims.commands([]);
  claims.writes(["ending_operation_outcome"]);
  // What the finalization settles still counts; its outcome lets the discard and the release go.
  feed(sim, recorded.finalized(["<last words>"]));
  claims.commands(heldCommands);
  claims.writes(["participant_words_heard", "participant_text_final", "ending_operation_outcome"]);
  // Words after it are later input.
  feed(sim, recorded.participantTurn(["<after Stop>"]));
  answerEnding(sim, before);

  assert.equal(sim.stored().lifecycle.phase, "ended");
  claims.commands([]);
  claims.writes(repeated("ending_operation_outcome", 2));
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);

  assert.deepEqual(
    sim.deliveries()[0]?.transcript.map(({ text }) => text),
    ["<words>", "<last words>"],
  );
  assert.equal(
    sim
      .passes()
      .filter((pass) => pass.commands.length > 0)
      .every((pass) => pass.report.stages.includes("S4")),
    true,
  );
});
