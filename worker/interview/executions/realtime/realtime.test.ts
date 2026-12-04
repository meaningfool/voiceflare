import assert from "node:assert/strict";
import { test } from "vitest";
import { automaticReply } from "../../capabilities/automaticReply.ts";
import { toolCalls } from "../../capabilities/toolCalls.ts";
import { heldDesign, perTurnDesign, toolDesign } from "../../capabilities/designs.testing.ts";
import { noTimers, propose, Schema, type Design } from "../../designs/api/design.ts";
import { toolViewsDesign, toolViewsInput } from "../../designs/api/toolViews.testing.ts";
import { goodbyeDesign } from "../../designs/goodbye/design.ts";
import { questionsDesign } from "../../designs/questions/design.ts";
import { sample } from "../../designs/api/inputSamples.testing.ts";
import { claim, repeated, summary, type Claims } from "../../run/claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  labelsSince,
  onRealtime,
  openingWrites,
  recorded,
  releaseCommands,
  turnWrites,
  type OpenAiFake,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";
import { closingInstruction } from "./closing.ts";

const goodbye = () => onRealtime(goodbyeDesign, sample("goodbye-interview-input/v1"));
const questions = () => onRealtime(questionsDesign, sample("questions-interview-input/v1"));

/** The same designs on a Run that allows interruption (D9). */
const interruptible = {
  goodbye: () => onRealtime(goodbyeDesign, sample("goodbye-interview-input/v1"), "allowed"),
  questions: () => onRealtime(questionsDesign, sample("questions-interview-input/v1"), "allowed"),
};

const steps = {
  steps: ["<step 1>", "<step 2>", "<step 3>"],
  toolDescription: "<tool>",
  sentence: "<s>",
};

/** The Run goes live and the opening is asked for, spoken and played. */
function openingPlayed(sim: RealtimeSimulation, openai: OpenAiFake): void {
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question>"]);
}

/** What creating the Run and `openingPlayed` send out: the call, the opening, their writes. */
function claimOpening(claims: Claims): void {
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(openingWrites);
}

/** The time limit at 60 s: the browser's presence reports every 5 s, the limit, one more report. */
const toTheTimeLimit = [
  ...repeated("browser_presence_report", 11),
  "timer_fired:lifecycle:TimeLimit",
  "browser_presence_report",
];

function eventsSince(sim: RealtimeSimulation, count: number): readonly (string | null)[] {
  return sim
    .passes()
    .slice(count)
    .map((pass) => pass.report.event);
}

test("X6 · Realtime · the closing instruction is package 7's approved wording, verbatim", () => {
  // Package 7's `closingInstruction` (`worker/providers/openaiRealtime/closing.ts`, approved on
  // 2026-11-05, #1025), read from it before the switch-over deleted it (#1080).
  const approved =
    "Speak only the following closing message, verbatim. Do not add, omit, or rephrase any words. Do not ask a question, request confirmation, or call a tool.";

  assert.equal(closingInstruction, approved);
});

test("S1 · X7 · Realtime · a committed input item is the commit, under the step current then; its transcript arrives later under the same id and fills the commit's place", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  claimOpening(claims);
  const before = sim.passes().length;
  const item = openai.startSpeaking();
  openai.endTurn(item, null);
  claims.commands([]);
  claims.writes([
    "participant_started_speaking",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
  ]);
  const reply = openai.latest();
  // The reply moves on before the answer's transcript arrives.
  openai.call(reply, "next_question");
  openai.settle();
  claims.commands([
    "answer call-1",
    `cancel ${reply}`,
    `clear output clear.${reply}`,
    "update move-2.0: Sample second question instructions., held",
    "respond move-2.3",
    "update move-2.5: Sample second question instructions., automatic",
  ]);
  claims.writes(["tool_call", ...repeated("usage_reported", 2)]);
  openai.transcribe(item, "<answer 1>");
  claims.commands([]);
  claims.writes(["usage_reported", "participant_text_final"]);

  assert.deepEqual(
    eventsSince(sim, before).filter((event) => event?.startsWith("participant") === true),
    ["participant_started_speaking", "participant_turn_ended", "participant_text_final"],
  );
  assert.deepEqual(
    sim.stored().record.transcript.map((entry) => ({ role: entry.role, step: entry.step })),
    [
      { role: "interviewer", step: "question-1" },
      { role: "participant", step: "question-1" },
      { role: "interviewer", step: "question-1" },
    ],
  );
  assert.deepEqual(sim.stored().record.transcript[1], {
    role: "participant",
    commitId: item,
    step: "question-1",
    text: "<answer 1>",
    ignored: false,
  });
});

const automatic = [automaticReply] as const;

/** An automatic step that also asks for a reply, letting the output finish, at a turn's end. */
const speaksAtTurnEnd: Design<null, null, typeof automatic> = {
  name: "speaks-at-turn-end",
  input: { version: "speaks-at-turn-end/test", schema: Schema.Null },
  declarations: {
    requires: automatic,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: () => 60_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({ state: null, opening: [] }),
  on: (state, event) => ({
    state,
    proposal:
      event.kind === "participant_turn_ended"
        ? propose({ kind: "speak", source: { kind: "model" }, inFlight: "finish" })
        : propose(),
  }),
  view: () => ({ stepLabel: "speaking", instructions: "<instructions>", replyMode: "automatic" }),
};

test("X1 · D8 · Realtime · OpenAI starts the automatic reply at a turn's end from the view it has; the Design's new view reaches the session after it, and a speak in that pass waits for that reply", () => {
  const sim = onRealtime(perTurnDesign, steps);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  // The design has no opening.
  claims.commands(["call create"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  openai.turn("<answer 1>");
  claims.commands(["update view.1: <step 2>, automatic"]);
  claims.writes(turnWrites);
  assert.deepEqual(
    sim.run().memory.performer?.playback.outputs.map(({ outputId, step }) => ({ outputId, step })),
    [{ outputId: "resp-1", step: "step-1" }],
  );
  openai.settle();
  openai.reply("resp-1", ["<reply 1>"]);
  openai.turn("<answer 2>");
  claims.commands(["update view.2: <step 3>, automatic"]);
  claims.writes(["output_words_produced", "usage_reported", "output_ended", ...turnWrites]);
  assert.deepEqual(
    openai.replies().map(({ instructions }) => instructions),
    ["<step 1>", "<step 2>"],
  );

  const speaking = onRealtime(speaksAtTurnEnd, null);
  const speakingClaims = claim(speaking, label);
  const provider = fakeOpenAi(speaking);
  goLive(speaking);
  provider.settle();
  provider.turn("<answer>");
  speakingClaims.commands(["call create"]);
  speakingClaims.writes(["start", "execution_connected", "browser_audio_ready", ...turnWrites]);
  provider.settle();
  speakingClaims.commands([]);
  speakingClaims.writes([]);
  provider.reply("resp-1", ["<automatic reply>"]);
  speakingClaims.commands(["respond reply-1.3"]);
  speakingClaims.writes(["output_words_produced", "usage_reported", "output_ended"]);
});

type Steps = Readonly<{ steps: readonly string[] }>;

const stepsSchema = Schema.Struct({ steps: Schema.Array(Schema.String) });

/** An automatic step whose turn-end pass moves on: it proposes `speak(model, cut)`. */
const movesAtTurnEnd: Design<number, Steps, typeof automatic> = {
  name: "moves-at-turn-end",
  input: { version: "moves-at-turn-end/test", schema: stepsSchema },
  declarations: {
    requires: automatic,
    taskKinds: [],
    timers: noTimers,
    timeLimitMs: () => 60_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({ state: 0, opening: [] }),
  on: (turns, event) =>
    event.kind === "participant_turn_ended"
      ? {
          state: turns + 1,
          proposal: propose({ kind: "speak", source: { kind: "model" }, inFlight: "cut" }),
        }
      : { state: turns, proposal: propose() },
  view: (turns, input) => ({
    stepLabel: `step-${String(turns + 1)}`,
    instructions: input.steps[turns] ?? "<after>",
    replyMode: "automatic",
  }),
};

test("D17 · X1 · X2 · Realtime · a move proposed with cut in the turn-end pass cuts OpenAI's automatic reply, as on Cascade, and asks for the move's reply", () => {
  const sim = onRealtime(movesAtTurnEnd, { steps: ["<step 1>", "<step 2>"] });
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  claims.commands(["call create"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  // OpenAI starts its automatic reply as the turn ends, before the move's update reaches it.
  openai.turn("<answer>");
  const automaticReply = openai.latest();
  claims.commands([
    "update move-1.0: <step 2>, held",
    `cancel ${automaticReply}`,
    `clear output clear.${automaticReply}`,
  ]);
  // The reply already cut is filed when OpenAI creates it.
  claims.writes([
    "participant_started_speaking",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "output_started",
    "usage_reported",
    "participant_text_final",
  ]);
  openai.settle();

  claims.commands(["respond move-1.3", "update move-1.5: <step 2>, automatic"]);
  claims.writes(repeated("usage_reported", 2));
  assert.deepEqual(
    openai.replies().map(({ instructions }) => instructions),
    ["<step 1>", "<step 2>"],
  );
  assert.deepEqual(sim.stored().record.transcript.at(-1), {
    role: "interviewer",
    outputId: automaticReply,
    step: "step-1",
    text: "",
    cut: true,
  });
});

test("X2 · Realtime · a reply the Performer did not ask for is cancelled before it is heard: while starting, in a held step, during a procedure", () => {
  const starting = goodbye();
  const startingClaims = claim(starting, label);
  feed(starting, recorded.connected("call-1"), recorded.responseCreated("resp-early", null));
  startingClaims.commands(["call create", "cancel resp-early", "clear output clear.resp-early"]);
  // Its creation still reports usage (D29).
  startingClaims.writes(["start", "execution_connected", "usage_reported"]);

  const held = onRealtime(heldDesign, steps);
  const heldClaims = claim(held, label);
  goLive(held);
  feed(held, recorded.responseCreated("resp-race", null));
  heldClaims.commands(["call create", "cancel resp-race", "clear output clear.resp-race"]);
  heldClaims.writes(["start", "execution_connected", "browser_audio_ready", "usage_reported"]);

  const moving = questions();
  const movingClaims = claim(moving, label);
  const openai = fakeOpenAi(moving);
  openingPlayed(moving, openai);
  claimOpening(movingClaims);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.call(reply, "next_question");
  movingClaims.commands([
    "answer call-1",
    `cancel ${reply}`,
    `clear output clear.${reply}`,
    "update move-2.0: Sample second question instructions., held",
  ]);
  movingClaims.writes([...turnWrites, "tool_call"]);
  feed(moving, recorded.responseCreated("resp-race", null));
  movingClaims.commands(["cancel resp-race", "clear output clear.resp-race"]);
  movingClaims.writes(["usage_reported"]);
  // None of them reached the Design or the Record.
  assert.equal(
    [starting, held, moving].some((sim) =>
      sim
        .stored()
        .record.transcript.some(
          (entry) => entry.role === "interviewer" && entry.outputId === "resp-race",
        ),
    ),
    false,
  );
});

test("X3 · D9 · R10 · Realtime · with interruption allowed, the participant speaking over the interviewer: OpenAI does not cut, Carry out does and the Record marks it cut, whatever the design; in closing input is closed", () => {
  const cuts = [interruptible.goodbye(), interruptible.questions()].map((sim) => {
    const claims = claim(sim, label);
    const openai = fakeOpenAi(sim);
    goLive(sim);
    openai.settle();
    openai.speak(openai.latest(), ["<words so far>"]);
    claims.commands(["call create", "respond reply-1.3"]);
    claims.writes([
      "start",
      "execution_connected",
      "browser_audio_ready",
      "usage_reported",
      "output_words_produced",
    ]);
    openai.startSpeaking();
    claims.commands(["cancel resp-1", "clear output clear.resp-1"]);
    claims.writes(["participant_started_speaking"]);

    return { interrupts: openai.interrupts(), entry: sim.stored().record.transcript.at(-1) };
  });

  const entry = { role: "interviewer", outputId: "reply-1", text: "<words so far>", cut: true };
  assert.deepEqual(cuts, [
    { interrupts: false, entry: { ...entry, step: "interviewing" } },
    { interrupts: false, entry: { ...entry, step: "question-1" } },
  ]);

  // In closing, turn detection is off: the farewell plays on.
  const closing = interruptible.goodbye();
  const claims = claim(closing, label);
  const openai = fakeOpenAi(closing);
  openingPlayed(closing, openai);
  claimOpening(claims);
  closing.advance(60_000 - closing.now());
  claims.commands(["update closing.0: -, input closed"]);
  claims.writes(toTheTimeLimit);
  openai.settle();
  claims.commands([`respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`]);
  claims.writes(["usage_reported"]);
  openai.speak(openai.latest(), ["Thank you."]);
  openai.startSpeaking();
  claims.commands([]);
  claims.writes(["output_words_produced"]);
  assert.equal(
    closing.stored().record.transcript.some((item) => "cut" in item && item.cut),
    false,
  );
});

/** The passes of a participant commit's two events, and whether the Design heard each. */
function commitPasses(sim: RealtimeSimulation, since: number) {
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

/** The participant's entries in the Record, in order. */
function participantEntries(sim: RealtimeSimulation) {
  return sim.stored().record.transcript.filter((entry) => entry.role === "participant");
}

test("D9 · X3 · Realtime · interruption not allowed, the default: speech over the interviewer cuts nothing, its commit reaches no Design, the reply OpenAI starts from it is cancelled before it is heard, the item leaves OpenAI's conversation once transcribed, and the Record keeps the words marked ignored", () => {
  const sim = goodbye();
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.speak(reply, ["<reply so far>"]);
  const commands = sim.commands().length;
  const passes = sim.passes().length;

  const leak = openai.startSpeaking("<leaked words>");
  assert.deepEqual(labelsSince(sim, commands), []);
  openai.endTurn(leak, "<leaked words>");
  const started = openai.latest();
  assert.notEqual(started, reply);
  // OpenAI's own reply to the leak is cancelled; the reply playing is not touched.
  assert.deepEqual(labelsSince(sim, commands), [`cancel ${started}`, `delete ${leak}`]);
  assert.deepEqual(commitPasses(sim, passes), [
    { event: "participant_turn_ended", design: false },
    { event: "participant_text_final", design: false },
  ]);
  openai.settle();
  openai.finish(reply);
  openai.play(reply);
  assert.deepEqual(openai.deleted(), [leak]);
  assert.equal(openai.interrupts(), false);
  assert.deepEqual(
    sim
      .stored()
      .record.transcript.filter((entry) => entry.role === "interviewer")
      .map((entry) => ({ outputId: entry.outputId, text: entry.text, cut: entry.cut })),
    [
      { outputId: "reply-1", text: "<question>", cut: false },
      { outputId: reply, text: "<reply so far>", cut: false },
    ],
  );

  // The next answer after the reply played is a turn again, and OpenAI's reply to it plays.
  const next = sim.commands().length;
  const nextPasses = sim.passes().length;
  const answer = openai.turn("<next answer>");
  assert.deepEqual(labelsSince(sim, next), []);
  assert.deepEqual(commitPasses(sim, nextPasses), [
    { event: "participant_turn_ended", design: true },
    { event: "participant_text_final", design: true },
  ]);
  assert.deepEqual(openai.inProgress(), [openai.latest()]);
  assert.deepEqual(
    participantEntries(sim).map(({ commitId, text, ignored }) => ({ commitId, text, ignored })),
    [
      { commitId: "item-1", text: "<answer>", ignored: false },
      { commitId: leak, text: "<leaked words>", ignored: true },
      { commitId: answer, text: "<next answer>", ignored: false },
    ],
  );
});

test("D9 · X2 · Realtime · interruption not allowed: when OpenAI starts no reply from the ignored commit, as it may while the model is responding, the reply to the participant's next turn still plays", () => {
  const sim = goodbye();
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.speak(reply, ["<reply so far>"]);
  const leak = openai.startSpeaking("<leaked words>");
  // The leak is committed and transcribed; OpenAI creates no response for it.
  feed(sim, recorded.turnCommitted(leak), recorded.transcribed(leak, "<leaked words>"));
  openai.settle();
  openai.finish(reply);
  openai.play(reply);
  const commands = sim.commands().length;

  openai.turn("<next answer>");
  const answered = openai.latest();
  assert.notEqual(answered, reply);
  assert.deepEqual(labelsSince(sim, commands), []);
  assert.deepEqual(openai.inProgress(), [answered]);
});

test("D9 · X3 · Realtime · interruption allowed: speech over the interviewer cuts it at once, OpenAI still cuts nothing itself, and the commit is a normal turn the next reply answers", () => {
  const sim = interruptible.goodbye();
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.speak(reply, ["<reply so far>"]);
  const commands = sim.commands().length;
  const passes = sim.passes().length;

  const over = openai.startSpeaking("<words over the reply>");
  assert.deepEqual(labelsSince(sim, commands), [`cancel ${reply}`, `clear output clear.${reply}`]);
  openai.settle();
  openai.endTurn(over, "<words over the reply>");
  const answered = openai.latest();
  assert.notEqual(answered, reply);
  assert.deepEqual(labelsSince(sim, commands), [`cancel ${reply}`, `clear output clear.${reply}`]);
  assert.deepEqual(commitPasses(sim, passes), [
    { event: "participant_turn_ended", design: true },
    { event: "participant_text_final", design: true },
  ]);
  assert.deepEqual(openai.inProgress(), [answered]);
  assert.equal(openai.interrupts(), false);
  assert.deepEqual(openai.deleted(), []);
  assert.deepEqual(participantEntries(sim).at(-1), {
    role: "participant",
    commitId: over,
    step: "interviewing",
    text: "<words over the reply>",
    ignored: false,
  });
  assert.deepEqual(
    sim
      .stored()
      .record.transcript.find((entry) => entry.role === "interviewer" && entry.outputId === reply),
    {
      role: "interviewer",
      outputId: reply,
      step: "interviewing",
      text: "<reply so far>",
      cut: true,
    },
  );
});

test("X4 · Realtime · every call is answered at once with package 7's fixed output; one not offered, or from a cut output, is recorded only", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  claimOpening(claims);
  openai.turn("<answer>");
  claims.commands([]);
  claims.writes(turnWrites);
  const reply = openai.latest();
  const before = sim.commands().length;
  openai.call(reply, "lookup");
  openai.call(reply, "next_question");
  // The reply was cut by the move; a call it still reports is recorded only, and answered.
  openai.call(reply, "next_question");
  claims.commands([
    "answer call-1",
    "answer call-2",
    `cancel ${reply}`,
    `clear output clear.${reply}`,
    "update move-2.0: Sample second question instructions., held",
    "answer call-3",
  ]);
  claims.writes(repeated("tool_call", 3));

  assert.deepEqual(
    sim
      .commands()
      .slice(before)
      .flatMap((command) =>
        command.driver === "side" && command.event.type === "conversation.item.create"
          ? [command.event.item]
          : [],
      ),
    ["call-1", "call-2", "call-3"].map((callId) => ({
      type: "function_call_output",
      call_id: callId,
      output: "{}",
    })),
  );
  assert.deepEqual(
    sim.stored().record.toolCalls.map(({ callId, disposition }) => ({ callId, disposition })),
    [
      { callId: "call-1", disposition: "not_offered" },
      { callId: "call-2", disposition: "to_design" },
      { callId: "call-3", disposition: "cut_output" },
    ],
  );
});

test("X4 · Realtime · a call is checked against the view its reply started from, not the current view", () => {
  const sim = onRealtime(toolViewsDesign, toolViewsInput);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  const reply = openai.latest();
  openai.speak(reply, ["<question>"]);
  claims.commands(["call create", "respond reply-1.3"]);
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
  claims.commands(["update view.1: <step 2>, automatic"]);
  claims.writes([]);
  openai.settle();
  openai.call(reply, "next_question");
  openai.call(reply, "finish_interview");
  claims.commands(["answer call-1", "answer call-2"]);
  claims.writes(repeated("tool_call", 2));

  assert.deepEqual(
    sim.stored().record.toolCalls.map(({ name, disposition }) => ({ name, disposition })),
    [
      { name: "next_question", disposition: "to_design" },
      { name: "finish_interview", disposition: "not_offered" },
    ],
  );
});

const toolsAndTasks = [automaticReply, toolCalls] as const;

type MidMove = Readonly<{ step: number; dropped: boolean }>;

/**
 * Step 1 offers `next_question` and `finish_interview`; `next_question` moves on with a cut and
 * starts a task whose result drops `finish_interview` from the view, whatever the step.
 */
const dropsMidMove: Design<MidMove, Steps, typeof toolsAndTasks> = {
  name: "drops-mid-move",
  input: { version: "drops-mid-move/test", schema: stepsSchema },
  declarations: {
    requires: toolsAndTasks,
    taskKinds: ["drop"],
    timers: noTimers,
    timeLimitMs: () => 600_000,
    closingAllowanceMs: () => 10_000,
  },
  start: () => ({
    state: { step: 1, dropped: false },
    opening: [{ kind: "speak", source: { kind: "model" }, inFlight: "finish" }],
  }),
  on: (state, event) => {
    if (event.kind === "task_result")
      return { state: { ...state, dropped: true }, proposal: propose() };

    if (event.kind === "tool_call" && event.name === "next_question")
      return {
        state: { ...state, step: state.step + 1 },
        proposal: propose(
          { kind: "speak", source: { kind: "model" }, inFlight: "cut" },
          { kind: "start_task", taskId: "drop-1", taskKind: "drop", input: null },
        ),
      };

    return { state, proposal: propose() };
  },
  view: (state, input) => ({
    stepLabel: `step-${String(state.step)}`,
    instructions: input.steps[state.step - 1] ?? "<after>",
    tools: [
      { name: "next_question", description: "<tool>" },
      ...(state.dropped ? [] : [{ name: "finish_interview", description: "<tool>" }]),
    ],
    replyMode: "automatic",
  }),
};

test("X4 · Realtime · a call is checked against the session OpenAI acknowledged when its reply started: a tool it still offered reaches the Design, even if the view dropped it during the move", () => {
  const sim = onRealtime(dropsMidMove, { steps: ["<step 1>", "<step 2>"] });
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready", "usage_reported"]);
  openai.call(openai.latest(), "next_question");
  claims.commands([
    "answer call-1",
    "cancel resp-1",
    "clear output clear.resp-1",
    "update move-2.0: <step 2>, held",
  ]);
  claims.writes(["tool_call"]);
  claims.tasks([{ kind: "start", taskId: "drop-1", taskKind: "drop", input: null }]);
  // The move's update, with finish_interview, is on its way; the view drops it before the reply.
  sim.send({ source: "task", kind: "task_result", taskId: "drop-1", result: null });
  claims.commands([]);
  claims.writes([]);
  openai.settle();
  claims.commands(["respond move-2.3", "update move-2.5: <step 2>, automatic"]);
  claims.writes(repeated("usage_reported", 2));
  const moved = openai.latest();
  assert.deepEqual(openai.replies().at(-1)?.tools, ["next_question", "finish_interview"]);
  openai.call(moved, "finish_interview");
  claims.commands(["answer call-2"]);
  claims.writes(["tool_call"]);

  assert.deepEqual(
    sim.stored().record.toolCalls.map(({ name, disposition }) => ({ name, disposition })),
    [
      { name: "next_question", disposition: "to_design" },
      { name: "finish_interview", disposition: "to_design" },
    ],
  );
});

test("S1 · S4 · Realtime · output stages: requested when Carry out asks, started when OpenAI creates the reply, ended at its end, played when its audio stopped, cut when stopped before", () => {
  // Interruption is allowed, so speech over the interviewer cuts it (X3).
  const sim = interruptible.questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);

  const stages = () =>
    sim
      .run()
      .memory.performer?.playback.outputs.map(({ outputId, stage }) => ({ outputId, stage }));

  goLive(sim);
  const requested = stages();
  openai.settle();
  const started = stages();
  openai.speak(openai.latest(), ["<question>"]);
  openai.finish(openai.latest());
  const ended = stages();
  openai.play(openai.latest());
  const played = stages();
  claimOpening(claims);
  openai.turn("<answer>");
  openai.speak(openai.latest(), ["<reply>"]);
  openai.startSpeaking();
  const cut = stages();
  claims.commands(["cancel resp-2", "clear output clear.resp-2"]);
  claims.writes([...turnWrites, "output_words_produced", "participant_started_speaking"]);

  assert.deepEqual(
    { requested, started, ended, played, cut },
    {
      requested: [{ outputId: "reply-1", stage: "requested" }],
      started: [{ outputId: "reply-1", stage: "started" }],
      ended: [{ outputId: "reply-1", stage: "ended" }],
      played: [{ outputId: "reply-1", stage: "played" }],
      cut: [
        { outputId: "reply-1", stage: "played" },
        { outputId: "resp-2", stage: "cut" },
      ],
    },
  );
});

test("X5 · D13 · Realtime · one procedure at a time: a move pre-empts the move in progress at once, and restored values come from the current view", () => {
  const sim = onRealtime(toolDesign, steps);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready", "usage_reported"]);
  openai.call(openai.latest(), "next_question");
  // The first move asks for its reply; before its restore is acknowledged, that reply moves on.
  openai.answer();
  openai.answer();
  claims.commands([
    "answer call-1",
    "cancel resp-1",
    "clear output clear.resp-1",
    "update move-2.0: <step 2>, held",
    "respond move-2.3",
    "update move-2.5: <step 2>, automatic",
  ]);
  claims.writes(["tool_call", ...repeated("usage_reported", 2)]);
  const second = openai.latest();
  openai.call(second, "next_question");
  openai.settle();

  claims.writes(["tool_call", ...repeated("usage_reported", 2)]);
  claims.commands([
    "answer call-2",
    `cancel ${second}`,
    `clear output clear.${second}`,
    "update move-3.0: <step 3>, held",
    "respond move-3.3",
    "update move-3.5: <step 3>, automatic",
  ]);
  assert.deepEqual(
    openai.replies().map(({ instructions }) => instructions),
    ["<step 1>", "<step 2>", "<step 3>"],
  );
});

test("X6 · R7 · Realtime · the closing removes the tools and closes input, commits the last words, then has the model repeat the farewell with no history, no tools and the lowest reasoning", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  claimOpening(claims);
  openai.startSpeaking("<last words>");
  claims.commands([]);
  claims.writes(["participant_started_speaking"]);
  const before = sim.commands().length;
  sim.advance(60_000 - sim.now());
  openai.settle();
  claims.commands([
    "update closing.0: -, input closed",
    "commit closing.2",
    `respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`,
  ]);
  // The commit reports the last words' usage, then their turn; their transcript, then the
  // farewell's creation, report theirs.
  claims.writes([
    ...toTheTimeLimit,
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    "usage_reported",
  ]);

  assert.deepEqual(
    sim
      .commands()
      .slice(before)
      .map((command) => (command.driver === "side" ? command.event : command)),
    [
      {
        type: "session.update",
        event_id: "closing.0",
        session: {
          type: "realtime",
          tools: [],
          tool_choice: "none",
          audio: { input: { turn_detection: null } },
        },
      },
      { type: "input_audio_buffer.commit", event_id: "closing.2" },
      {
        type: "response.create",
        event_id: "closing.5",
        response: {
          output_modalities: ["audio"],
          instructions: `${closingInstruction}\n\nThank you. Goodbye.`,
          input: [],
          conversation: "auto",
          reasoning: { effort: "minimal" },
          tools: [],
          tool_choice: "none",
          metadata: { runtime_operation_id: "closing" },
        },
      },
    ],
  );
  // The last words were committed and filed before the closing.
  assert.deepEqual(
    sim.stored().record.transcript.map(({ role, text }) => ({ role, text })),
    [
      { role: "interviewer", text: "<question>" },
      { role: "participant", text: "<last words>" },
    ],
  );
});

test("X8 · D26 · Realtime · a Wait timer's expiry is a provider failure: an update OpenAI never acknowledges fails the Run 5 s after it was sent, not before", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  claimOpening(claims);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.call(reply, "next_question");
  claims.commands([
    "answer call-1",
    `cancel ${reply}`,
    `clear output clear.${reply}`,
    "update move-2.0: Sample second question instructions., held",
  ]);
  claims.writes([...turnWrites, "tool_call"]);
  const movedAt = sim.now();
  sim.advance(4_999);
  claims.commands([]);
  claims.writes([]);
  assert.equal(sim.stored().lifecycle.phase, "live");
  sim.advance(1);
  // What the move cut needs nothing more: Ending settles input and hangs up.
  claims.commands(releaseCommands);
  claims.writes(["provider_failure"]);

  assert.equal(
    sim.passes().find((pass) => pass.report.event === "provider_failure")?.at,
    movedAt + 5_000,
  );
  assert.deepEqual(sim.stored().lifecycle.end, {
    reason: "runtime_failed",
    outcome: "failed",
    cause: "failure: provider_failure: updates_acknowledged_timeout",
    interrupted: true,
  });
});

test("R9 · S4 · Realtime · commands go out only from Carry out; in Ending input closes, nothing new starts and each operation is its commands", () => {
  const sim = questions();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<words>"]);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(["cancel resp-1", "clear output ending:stop_output#1", ...releaseCommands]);
  claims.writes(["stop"]);
  // A reply OpenAI still starts in Ending is cancelled: nothing new starts.
  feed(sim, recorded.responseCreated("resp-late", null));
  claims.commands(["cancel resp-late"]);
  claims.writes(["usage_reported"]);
  openai.settle();

  assert.equal(sim.stored().lifecycle.phase, "ended");
  claims.commands([]);
  claims.writes(["usage_reported", ...repeated("ending_operation_outcome", 5)]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);

  assert.equal(
    sim
      .passes()
      .filter((pass) => pass.commands.length > 0)
      .every((pass) => pass.report.stages.includes("S4")),
    true,
  );
});
