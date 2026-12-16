import { expect, test } from "vitest";
import { noTimers, propose, Schema, type Design } from "../../designs/api/design.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import { withFarewell } from "../../designs/api/inputSamples.testing.ts";
import { claim, repeated, summary } from "../../run/claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  labelsSince,
  onRealtime,
  onSteps,
  openingWrites,
  recorded,
  releaseCommands,
  turnWrites,
  type OpenAiFake,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";

/**
 * The instruction the closing reply is given before its sentence, as approved on 2026-11-05
 * (#1025): written out here, so that any change of the wording fails this test.
 */
const closingInstruction =
  "Speak only the following closing message, verbatim. Do not add, omit, or rephrase any words. Do not ask a question, request confirmation, or call a tool.";

const withFarewellRun = () => onRealtime(providerLedDesign, withFarewell);

const stepped = () => onSteps();

/** The same designs on a Run that allows interruption (D9). */
const interruptible = {
  withFarewell: () => onRealtime(providerLedDesign, withFarewell, "allowed"),
  stepped: () => onSteps("allowed"),
};

type Steps = Readonly<{ steps: readonly string[] }>;

const stepsSchema = Schema.Struct({ steps: Schema.Array(Schema.String) });

const steps = { steps: ["<step 1>", "<step 2>", "<step 3>"] };

const declarations = {
  timers: noTimers,
  timeLimitMs: () => 600_000,
  closingAllowanceMs: () => 10_000,
};

/** Each turn's end moves to the next step, without asking for anything: OpenAI replies alone. */
const perTurnDesign: Design<number, Steps> = {
  name: "per-turn",
  input: { version: "per-turn/test", schema: stepsSchema },
  declarations,
  start: () => ({ state: 0, opening: [] }),
  on: (step, event) => ({
    state: event.kind === "participant_turn_ended" ? step + 1 : step,
    proposal: propose(),
  }),
  view: (step, input) => ({
    stepLabel: `step-${String(step + 1)}`,
    instructions: input.steps[step] ?? "<after>",
    tools: [],
  }),
};

/** The Run goes live and the opening is asked for, spoken and played. */
function openingPlayed(sim: RealtimeSimulation, openai: OpenAiFake): void {
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question>"]);
}

/**
 * What creating the Run and `openingPlayed` send out: the call and the opening; their writes are
 * `openingWrites`.
 */
const openingCommands = ["call create", "respond reply-1.3"];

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

test("S1 · X7 · Realtime · a committed input item is the commit, under the step current then; its transcript arrives later under the same id and fills the commit's place", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  expect(claims.commands()).toEqual(openingCommands);
  expect(claims.writes()).toEqual(openingWrites);
  const before = sim.passes().length;
  const item = openai.startSpeaking();
  openai.endTurn(item, null);
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual([
    "participant_started_speaking",
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
  ]);
  const reply = openai.latest();
  // The reply moves on before the answer's transcript arrives: the move's reply waits for it.
  openai.call(reply, "next_question");
  openai.finish(reply);
  openai.settle();
  expect(claims.commands()).toEqual([
    "answer call-1",
    "update reply-2.1: <step 2>, automatic",
    "respond reply-2.3",
  ]);
  expect(claims.writes()).toEqual([
    "tool_call",
    "usage_reported",
    "output_ended",
    "usage_reported",
  ]);
  openai.transcribe(item, "<answer 1>");
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["usage_reported", "participant_text_final"]);

  expect(
    eventsSince(sim, before).filter((event) => event?.startsWith("participant") === true),
  ).toStrictEqual([
    "participant_started_speaking",
    "participant_turn_ended",
    "participant_text_final",
  ]);
  expect(
    sim.stored().record.transcript.map((entry) => ({
      role: entry.role,
      step: entry.step,
    })),
  ).toStrictEqual([
    { role: "agent", step: "step-1" },
    { role: "participant", step: "step-1" },
    { role: "agent", step: "step-1" },
  ]);
  expect(sim.stored().record.transcript[1]).toStrictEqual({
    role: "participant",
    commitId: item,
    step: "step-1",
    text: "<answer 1>",
    ignored: false,
  });
});

/** A step that also asks for a reply at a turn's end, which lets the output in flight finish. */
const speaksAtTurnEnd: Design<null, null> = {
  name: "speaks-at-turn-end",
  input: { version: "speaks-at-turn-end/test", schema: Schema.Null },
  declarations: { ...declarations, timeLimitMs: () => 60_000 },
  start: () => ({ state: null, opening: [] }),
  on: (state, event) => ({
    state,
    proposal: event.kind === "participant_turn_ended" ? propose({ kind: "speak" }) : propose(),
  }),
  view: () => ({
    stepLabel: "speaking",
    instructions: "<instructions>",
    tools: [],
  }),
};

test("X1 · D8 · Realtime · OpenAI starts the automatic reply at a turn's end from the view it has; the Design's new view reaches the session after it, and a speak in that pass waits for that reply", () => {
  const sim = onRealtime(perTurnDesign, steps);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  // The design has no opening.
  expect(claims.commands()).toEqual(["call create"]);
  expect(claims.writes()).toEqual(["start", "execution_connected", "browser_audio_ready"]);
  openai.turn("<answer 1>");
  expect(claims.commands()).toEqual(["update view.1: <step 2>, automatic"]);
  expect(claims.writes()).toEqual(turnWrites);
  expect(
    sim.run().memory.performer?.playback.outputs.map(({ outputId, step }) => ({
      outputId,
      step,
    })),
  ).toStrictEqual([{ outputId: "resp-1", step: "step-1" }]);
  openai.settle();
  openai.reply("resp-1", ["<reply 1>"]);
  openai.turn("<answer 2>");
  expect(claims.commands()).toEqual(["update view.2: <step 3>, automatic"]);
  expect(claims.writes()).toEqual([
    "output_words_produced",
    "usage_reported",
    "output_ended",
    ...turnWrites,
  ]);
  expect(openai.replies().map(({ instructions }) => instructions)).toStrictEqual([
    "<step 1>",
    "<step 2>",
  ]);

  const speaking = onRealtime(speaksAtTurnEnd, null);
  const speakingClaims = claim(speaking, label);
  const provider = fakeOpenAi(speaking);
  goLive(speaking);
  provider.settle();
  provider.turn("<answer>");
  expect(speakingClaims.commands()).toEqual(["call create"]);
  expect(speakingClaims.writes()).toEqual([
    "start",
    "execution_connected",
    "browser_audio_ready",
    ...turnWrites,
  ]);
  provider.settle();
  expect(speakingClaims.commands()).toEqual([]);
  expect(speakingClaims.writes()).toEqual([]);
  provider.reply("resp-1", ["<automatic reply>"]);
  expect(speakingClaims.commands()).toEqual(["respond reply-1.3"]);
  expect(speakingClaims.writes()).toEqual([
    "output_words_produced",
    "usage_reported",
    "output_ended",
  ]);
});

test("X2 · Realtime · a reply the Performer did not ask for is cancelled before it is heard: while starting, during a procedure, once the closing began", () => {
  const starting = withFarewellRun();
  const startingClaims = claim(starting, label);
  feed(starting, recorded.connected("call-1"), recorded.responseCreated("resp-early", null));
  expect(startingClaims.commands()).toEqual([
    "call create",
    "cancel resp-early",
    "clear output clear.resp-early",
  ]);
  // Its creation still reports usage (D29).
  expect(startingClaims.writes()).toEqual(["start", "execution_connected", "usage_reported"]);

  // The move's reply waits for the reply that called the tool to play out.
  const moving = stepped();
  const movingClaims = claim(moving, label);
  const openai = fakeOpenAi(moving);
  openingPlayed(moving, openai);
  expect(movingClaims.commands()).toEqual(openingCommands);
  expect(movingClaims.writes()).toEqual(openingWrites);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.speak(reply, ["<reply>"]);
  openai.call(reply, "next_question");
  expect(movingClaims.commands()).toEqual(["answer call-1"]);
  expect(movingClaims.writes()).toEqual([...turnWrites, "output_words_produced", "tool_call"]);
  feed(moving, recorded.responseCreated("resp-race", null));
  // The reply playing is not cleared with it.
  expect(movingClaims.commands()).toEqual(["cancel resp-race"]);
  expect(movingClaims.writes()).toEqual(["usage_reported"]);

  // The finish hand-off: a reply OpenAI starts once the closing began never plays.
  const closing = stepped();
  const closingClaims = claim(closing, label);
  const provider = fakeOpenAi(closing);
  openingPlayed(closing, provider);
  expect(closingClaims.commands()).toEqual(openingCommands);
  expect(closingClaims.writes()).toEqual(openingWrites);
  provider.turn("<answer>");
  const last = provider.latest();
  provider.call(last, "next_question");
  provider.finish(last);
  provider.settle();
  provider.reply(provider.latest(), ["<last question>"]);
  expect(closingClaims.commands()).toEqual([
    "answer call-1",
    "update reply-2.1: <step 2>, automatic",
    "respond reply-2.3",
  ]);
  expect(closingClaims.writes()).toEqual([
    ...turnWrites,
    "tool_call",
    "usage_reported",
    "output_ended",
    "usage_reported",
    "output_words_produced",
    "usage_reported",
    "output_ended",
  ]);
  // The participant answers; the last `next_question` closes, and OpenAI starts a reply of its
  // own while the closing waits for the reply that called it.
  provider.turn("<last answer>");
  const final = provider.latest();
  provider.call(final, "next_question");
  feed(closing, recorded.responseCreated("resp-handoff", null));
  // Its audio is not cleared: the reply the closing waits for is still produced, and a clear would
  // cut it if it played by the time the clear reached OpenAI.
  expect(closingClaims.commands()).toEqual([
    "answer call-2",
    "update closing.0: -, input closed",
    "cancel resp-handoff",
  ]);
  expect(closingClaims.writes()).toEqual([...turnWrites, "tool_call", "usage_reported"]);
  provider.finish(final);
  provider.settle();
  expect(closingClaims.commands()).toEqual([
    `respond closing.5: ${closingInstruction}\n\n<farewell>`,
  ]);
  expect(closingClaims.writes()).toEqual([
    "usage_reported",
    "output_ended",
    ...repeated("usage_reported", 2),
  ]);

  // None of them reached the Design or the Record.
  expect(
    [starting, moving, closing].some((sim) =>
      sim
        .stored()
        .record.transcript.some(
          (entry) =>
            entry.role === "agent" &&
            ["resp-early", "resp-race", "resp-handoff"].includes(entry.outputId),
        ),
    ),
  ).toBe(false);
});

test("Realtime · a reply the Runtime did not ask for is cancelled without clearing the audio while the reply the Run waits for is still produced: once that reply's audio starts, the clear would cut it", () => {
  // The last `next_question` closes while its reply is still produced, with no audio yet.
  const closing = stepped();
  const openai = fakeOpenAi(closing);
  openingPlayed(closing, openai);
  openai.turn("<answer>");
  const second = openai.latest();
  openai.call(second, "next_question");
  openai.finish(second);
  openai.settle();
  openai.reply(openai.latest(), ["<last question>"]);
  openai.turn("<last answer>");
  const final = openai.latest();
  const sent = closing.commands().length;
  openai.call(final, "next_question");
  feed(closing, recorded.responseCreated("resp-handoff", null));
  expect(labelsSince(closing, sent)).toEqual([
    "answer call-2",
    "update closing.0: -, input closed",
    "cancel resp-handoff",
  ]);

  // The final reply's audio starts before OpenAI handles what the Runtime sent.
  openai.speak(final, ["<last words>"]);
  openai.settle();
  openai.finish(final);
  openai.play(final);

  expect(
    closing
      .stored()
      .record.transcript.filter((entry) => entry.role === "agent")
      .map((entry) => [entry.text, entry.cut]),
  ).toEqual([
    ["<question>", false],
    ["", false],
    ["<last question>", false],
    ["<last words>", false],
  ]);
});

/** The passes of a participant commit's two events, and whether the Design heard each. */
function commitPasses(sim: RealtimeSimulation, since: number) {
  return sim
    .passes()
    .slice(since)
    .flatMap((pass) =>
      pass.report.event === "participant_turn_ended" ||
      pass.report.event === "participant_text_final"
        ? [
            {
              event: pass.report.event,
              design: pass.report.stages.includes("S2"),
            },
          ]
        : [],
    );
}

/** The participant's entries in the Record, in order. */
function participantEntries(sim: RealtimeSimulation) {
  return sim.stored().record.transcript.filter((entry) => entry.role === "participant");
}

test("D9 · X3 · Realtime · interruption not allowed, the default: speech over the agent cuts nothing, its commit reaches no Design, the reply OpenAI starts from it is cancelled before it is heard, the item leaves OpenAI's conversation once transcribed, and the Record keeps the words marked ignored", () => {
  const sim = withFarewellRun();
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.speak(reply, ["<reply so far>"]);
  const commands = sim.commands().length;
  const passes = sim.passes().length;

  const leak = openai.startSpeaking("<leaked words>");
  expect(labelsSince(sim, commands)).toStrictEqual([]);
  openai.endTurn(leak, "<leaked words>");
  const started = openai.latest();
  expect(started).not.toBe(reply);
  // OpenAI's own reply to the leak is cancelled; the reply playing is not touched.
  expect(labelsSince(sim, commands)).toStrictEqual([`cancel ${started}`, `delete ${leak}`]);
  expect(commitPasses(sim, passes)).toStrictEqual([
    { event: "participant_turn_ended", design: false },
    { event: "participant_text_final", design: false },
  ]);
  openai.settle();
  openai.finish(reply);
  openai.play(reply);
  expect(openai.deleted()).toStrictEqual([leak]);
  expect(openai.interrupts()).toBe(false);
  expect(
    sim
      .stored()
      .record.transcript.filter((entry) => entry.role === "agent")
      .map((entry) => ({
        outputId: entry.outputId,
        text: entry.text,
        cut: entry.cut,
      })),
  ).toStrictEqual([
    { outputId: "reply-1", text: "<question>", cut: false },
    { outputId: reply, text: "<reply so far>", cut: false },
  ]);

  // The next answer after the reply played is a turn again, and OpenAI's reply to it plays.
  const next = sim.commands().length;
  const nextPasses = sim.passes().length;
  const answer = openai.turn("<next answer>");
  expect(labelsSince(sim, next)).toStrictEqual([]);
  expect(commitPasses(sim, nextPasses)).toStrictEqual([
    { event: "participant_turn_ended", design: true },
    { event: "participant_text_final", design: true },
  ]);
  expect(openai.inProgress()).toStrictEqual([openai.latest()]);
  expect(
    participantEntries(sim).map(({ commitId, text, ignored }) => ({
      commitId,
      text,
      ignored,
    })),
  ).toStrictEqual([
    { commitId: "item-1", text: "<answer>", ignored: false },
    { commitId: leak, text: "<leaked words>", ignored: true },
    { commitId: answer, text: "<next answer>", ignored: false },
  ]);
});

test("D9 · X2 · Realtime · interruption not allowed: when OpenAI starts no reply from the ignored commit, as it may while the model is responding, the reply to the participant's next turn still plays", () => {
  const sim = withFarewellRun();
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
  expect(answered).not.toBe(reply);
  expect(labelsSince(sim, commands)).toStrictEqual([]);
  expect(openai.inProgress()).toStrictEqual([answered]);
});

test("D9 · X3 · R10 · Realtime · interruption allowed: speech over the agent cuts it at once, OpenAI still cuts nothing itself, the commit is a normal turn the next reply answers, and in closing input is closed", () => {
  const sim = interruptible.withFarewell();
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.speak(reply, ["<reply so far>"]);
  const commands = sim.commands().length;
  const passes = sim.passes().length;

  const over = openai.startSpeaking("<words over the reply>");
  expect(labelsSince(sim, commands)).toStrictEqual([
    `cancel ${reply}`,
    `clear output clear.${reply}`,
  ]);
  openai.settle();
  openai.endTurn(over, "<words over the reply>");
  const answered = openai.latest();
  expect(answered).not.toBe(reply);
  expect(labelsSince(sim, commands)).toStrictEqual([
    `cancel ${reply}`,
    `clear output clear.${reply}`,
  ]);
  expect(commitPasses(sim, passes)).toStrictEqual([
    { event: "participant_turn_ended", design: true },
    { event: "participant_text_final", design: true },
  ]);
  expect(openai.inProgress()).toStrictEqual([answered]);
  expect(openai.interrupts()).toBe(false);
  expect(openai.deleted()).toStrictEqual([]);
  expect(participantEntries(sim).at(-1)).toStrictEqual({
    role: "participant",
    commitId: over,
    step: "conversation",
    text: "<words over the reply>",
    ignored: false,
  });
  expect(
    sim
      .stored()
      .record.transcript.find((entry) => entry.role === "agent" && entry.outputId === reply),
  ).toStrictEqual({
    role: "agent",
    outputId: reply,
    step: "conversation",
    text: "<reply so far>",
    cut: true,
  });

  // In closing, turn detection is off: the farewell plays on without being cut.
  const closing = interruptible.withFarewell();
  const closingClaims = claim(closing, label);
  const closingOpenAi = fakeOpenAi(closing);
  openingPlayed(closing, closingOpenAi);
  expect(closingClaims.commands()).toEqual(openingCommands);
  expect(closingClaims.writes()).toEqual(openingWrites);
  closing.advance(60_000 - closing.now());
  expect(closingClaims.commands()).toEqual(["update closing.0: -, input closed"]);
  expect(closingClaims.writes()).toEqual(toTheTimeLimit);
  closingOpenAi.settle();
  expect(closingClaims.commands()).toEqual([
    `respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`,
  ]);
  expect(closingClaims.writes()).toEqual(["usage_reported"]);
  closingOpenAi.speak(closingOpenAi.latest(), ["Thank you."]);
  closingOpenAi.startSpeaking();
  expect(closingClaims.commands()).toEqual([]);
  expect(closingClaims.writes()).toEqual(["output_words_produced"]);
  expect(closing.stored().record.transcript.some((item) => "cut" in item && item.cut)).toBe(false);
});

test("X4 · Realtime · every call is answered at once with its fixed output; one not offered, or from a cut output, is recorded only", () => {
  // Interruption is allowed, so speech over the agent cuts it (X3).
  const sim = interruptible.stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  expect(claims.commands()).toEqual(openingCommands);
  expect(claims.writes()).toEqual(openingWrites);
  openai.turn("<answer>");
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(turnWrites);
  const reply = openai.latest();
  const before = sim.commands().length;
  openai.speak(reply, ["<reply>"]);
  openai.call(reply, "lookup");
  const over = openai.startSpeaking("<words over the reply>");
  // The reply was cut; a call it still reports is recorded only, and answered.
  openai.call(reply, "next_question");
  expect(claims.commands()).toEqual([
    "answer call-1",
    `cancel ${reply}`,
    `clear output clear.${reply}`,
    "answer call-2",
  ]);
  expect(claims.writes()).toEqual([
    "output_words_produced",
    "tool_call",
    "participant_started_speaking",
    "tool_call",
  ]);
  // The words over the reply are a turn; OpenAI's reply to it calls the tool, as offered.
  openai.endTurn(over, "<words over the reply>");
  openai.call(openai.latest(), "next_question");
  expect(claims.commands()).toEqual(["answer call-3"]);
  expect(claims.writes()).toEqual([...turnWrites.slice(1), "tool_call"]);

  expect(
    sim
      .commands()
      .slice(before)
      .flatMap((command) =>
        command.driver === "side" && command.event.type === "conversation.item.create"
          ? [command.event.item]
          : [],
      ),
  ).toStrictEqual(
    ["call-1", "call-2", "call-3"].map((callId) => ({
      type: "function_call_output",
      call_id: callId,
      output: "{}",
    })),
  );
  expect(
    sim.stored().record.toolCalls.map(({ callId, disposition }) => ({
      callId,
      disposition,
    })),
  ).toStrictEqual([
    { callId: "call-1", disposition: "not_offered" },
    { callId: "call-2", disposition: "cut_output" },
    { callId: "call-3", disposition: "to_design" },
  ]);
});

/** When the tool-views design moves to its second step: soon after its opening was asked for. */
const moveOnAfterMs = 1_000;

const MoveOn = Schema.TaggedUnion({ MoveOn: {} });

/**
 * A design whose tools change with its step: step 1 offers `next_question`; its timer, set with
 * the opening, moves it to step 2, which offers `finish` instead, without speaking.
 * Every call it hears changes nothing.
 */
const toolViewsDesign: Design<number, Steps, typeof MoveOn.Type> = {
  name: "tool-views",
  input: { version: "tool-views/test", schema: stepsSchema },
  declarations: { ...declarations, timers: MoveOn },
  start: () => ({
    state: 1,
    opening: [
      { kind: "speak" },
      {
        kind: "set_timer",
        timer: { id: "move-1", body: MoveOn.cases.MoveOn.make({}) },
        afterMs: moveOnAfterMs,
      },
    ],
  }),
  on: (step, event) => ({
    state: event.kind === "timer_fired" ? 2 : step,
    proposal: propose(),
  }),
  view: (step, input) => ({
    stepLabel: `step-${String(step)}`,
    instructions: input.steps[step - 1] ?? "",
    tools: [{ name: step === 1 ? "next_question" : "finish", description: "<tool>" }],
  }),
};

test("X4 · Realtime · a call is checked against the view its reply started from, not the current view", () => {
  const sim = onRealtime(toolViewsDesign, steps);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  const reply = openai.latest();
  openai.speak(reply, ["<question>"]);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  expect(claims.writes()).toEqual([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  // The view moves to step 2, which offers finish instead of next_question; with no
  // procedure running, it reaches the session at once, for the next reply.
  sim.advance(moveOnAfterMs);
  expect(claims.commands()).toEqual(["update view.1: <step 2>, automatic"]);
  expect(claims.writes()).toEqual([]);
  openai.settle();
  openai.call(reply, "next_question");
  openai.call(reply, "finish");
  expect(claims.commands()).toEqual(["answer call-1", "answer call-2"]);
  expect(claims.writes()).toEqual(repeated("tool_call", 2));

  expect(
    sim.stored().record.toolCalls.map(({ name, disposition }) => ({ name, disposition })),
  ).toStrictEqual([
    { name: "next_question", disposition: "to_design" },
    { name: "finish", disposition: "not_offered" },
  ]);
});

test("S1 · S4 · Realtime · output stages: requested when Carry out asks, started when OpenAI creates the reply, ended at its end, played when its audio stopped, cut when stopped before", () => {
  // Interruption is allowed, so speech over the agent cuts it (X3).
  const sim = interruptible.stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);

  const stages = () =>
    sim.run().memory.performer?.playback.outputs.map(({ outputId, stage }) => ({
      outputId,
      stage,
    }));

  goLive(sim);
  const requested = stages();
  openai.settle();
  const started = stages();
  openai.speak(openai.latest(), ["<question>"]);
  openai.finish(openai.latest());
  const ended = stages();
  openai.play(openai.latest());
  const played = stages();
  expect(claims.commands()).toEqual(openingCommands);
  expect(claims.writes()).toEqual(openingWrites);
  openai.turn("<answer>");
  openai.speak(openai.latest(), ["<reply>"]);
  openai.startSpeaking();
  const cut = stages();
  expect(claims.commands()).toEqual(["cancel resp-2", "clear output clear.resp-2"]);
  expect(claims.writes()).toEqual([
    ...turnWrites,
    "output_words_produced",
    "participant_started_speaking",
  ]);

  expect({ requested, started, ended, played, cut }).toStrictEqual({
    requested: [{ outputId: "reply-1", stage: "requested" }],
    started: [{ outputId: "reply-1", stage: "started" }],
    ended: [{ outputId: "reply-1", stage: "ended" }],
    played: [{ outputId: "reply-1", stage: "played" }],
    cut: [
      { outputId: "reply-1", stage: "played" },
      { outputId: "resp-2", stage: "cut" },
    ],
  });
});

test("X6 · R7 · Realtime · the closing removes the tools and closes input, commits the last words, then has the model repeat the farewell with no history, no tools and the lowest reasoning", () => {
  const sim = withFarewellRun();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  expect(claims.commands()).toEqual(openingCommands);
  expect(claims.writes()).toEqual(openingWrites);
  openai.startSpeaking("<last words>");
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["participant_started_speaking"]);
  const before = sim.commands().length;
  sim.advance(60_000 - sim.now());
  openai.settle();
  expect(claims.commands()).toEqual([
    "update closing.0: -, input closed",
    "commit closing.2",
    `respond closing.5: ${closingInstruction}\n\nThank you. Goodbye.`,
  ]);
  // The commit reports the last words' usage, then their turn; their transcript, then the
  // farewell's creation, report theirs.
  expect(claims.writes()).toEqual([
    ...toTheTimeLimit,
    "usage_reported",
    "participant_turn_ended",
    "usage_reported",
    "participant_text_final",
    "usage_reported",
  ]);

  expect(
    sim
      .commands()
      .slice(before)
      .map((command) => (command.driver === "side" ? command.event : command)),
  ).toStrictEqual([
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
  ]);
  // The last words were committed and filed before the closing.
  expect(sim.stored().record.transcript.map(({ role, text }) => ({ role, text }))).toStrictEqual([
    { role: "agent", text: "<question>" },
    { role: "participant", text: "<last words>" },
  ]);
});

test("X8 · D26 · Realtime · a Wait timer's expiry is a provider failure: an update OpenAI never acknowledges fails the Run 5 s after it was sent, not before", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  openingPlayed(sim, openai);
  expect(claims.commands()).toEqual(openingCommands);
  expect(claims.writes()).toEqual(openingWrites);
  openai.turn("<answer>");
  const reply = openai.latest();
  openai.call(reply, "next_question");
  openai.finish(reply);
  expect(claims.commands()).toEqual(["answer call-1", "update reply-2.1: <step 2>, automatic"]);
  expect(claims.writes()).toEqual([...turnWrites, "tool_call", "usage_reported", "output_ended"]);
  const movedAt = sim.now();
  sim.advance(4_999);
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual([]);
  expect(sim.stored().lifecycle.phase).toBe("live");
  sim.advance(1);
  // Nothing plays: Ending settles input and hangs up.
  expect(claims.commands()).toEqual(releaseCommands);
  expect(claims.writes()).toEqual(["provider_failure"]);

  expect(sim.passes().find((pass) => pass.report.event === "provider_failure")?.at).toBe(
    movedAt + 5_000,
  );
  expect(sim.stored().lifecycle.end).toStrictEqual({
    reason: "runtime_failed",
    outcome: "failed",
    cause: "failure: provider_failure: updates_acknowledged_timeout",
    interrupted: true,
  });
});

test("R9 · S4 · Realtime · commands go out only from Carry out; in Ending input closes, nothing new starts and each operation is its commands", () => {
  const sim = stepped();
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<words>"]);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  expect(claims.writes()).toEqual([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual([
    "cancel resp-1",
    "clear output ending:stop_output#1",
    ...releaseCommands,
  ]);
  expect(claims.writes()).toEqual(["stop"]);
  // A reply OpenAI still starts in Ending is cancelled: nothing new starts.
  feed(sim, recorded.responseCreated("resp-late", null));
  expect(claims.commands()).toEqual(["cancel resp-late", "clear output clear.resp-late"]);
  expect(claims.writes()).toEqual(["usage_reported"]);
  openai.settle();

  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["usage_reported", ...repeated("ending_operation_outcome", 5)]);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);

  expect(
    sim
      .passes()
      .filter((pass) => pass.commands.length > 0)
      .every((pass) => pass.report.stages.includes("S4")),
  ).toBe(true);
});
