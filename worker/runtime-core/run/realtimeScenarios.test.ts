/**
 * Realtime scenarios end to end through the simulated host, judged by what leaves the Run: the
 * commands OpenAI's call receives and the results the application is delivered, each claimed in
 * full (`claims.testing.ts`), with the Run's phase and its transcript. How the passes record
 * their work in storage is the pass tests' and the execution tests' concern, not these
 * scenarios'.
 */
import { expect, test } from "vitest";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import { withFarewell } from "../designs/api/inputSamples.testing.ts";
import { claim, summary } from "./claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  onRealtime,
  onSteps,
  recorded,
  releaseCommands,
  type OpenAiFake,
  type RealtimeSimulation,
} from "./realtime.testing.ts";

const stepped = () => onSteps();

/** What leaves a scenario's Run: the commands sent and the results delivered. */
const observable = ["command", "delivery"] as const;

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
 * end.
 */
const firstAnswerCommands = ["call create", "respond reply-1.3"];

test("Realtime · the first view sets up the call; the opening is asked for once browser audio is ready and the call connected", () => {
  const sim = stepped();
  const claims = claim(sim, label, observable);
  expect(sim.commands()).toStrictEqual([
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
            parameters: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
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
  expect(claims.commands()).toEqual(["call create"]);
  sim.raw({ type: "call.connected", callId: "call-1" });
  expect(claims.commands()).toEqual([]);
  sim.send({ source: "browser", kind: "browser_audio_ready" });

  expect(claims.commands()).toEqual(["respond reply-1.3"]);
  expect(sim.stored().lifecycle.phase).toBe("live");
});

test("Realtime · next_question with speech beside it: the speech plays out, nothing cut, then the move's reply asks for the next step from its view", () => {
  const sim = stepped();
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  const reply = openai.latest();
  openai.speak(reply, ["<speech beside the move>"]);
  openai.call(reply, "next_question");
  expect(claims.commands()).toEqual(["answer call-1"]);
  openai.finish(reply);
  // The move's reply waits for the speech beside it to play to its end.
  expect(claims.commands()).toEqual([]);
  openai.play(reply);
  openai.settle();

  expect(claims.commands()).toEqual(["update reply-2.1: <step 2>, automatic", "respond reply-2.3"]);
  expect(openai.replies().at(-1)).toStrictEqual({
    instructions: "<step 2>",
    tools: ["next_question"],
    unansweredCalls: 0,
  });
  // The reply beside the move stays in the Record under its own step, with all its words.
  expect(
    sim
      .stored()
      .record.transcript.find((entry) => entry.role === "agent" && entry.outputId === reply),
  ).toStrictEqual({
    role: "agent",
    outputId: reply,
    step: "step-1",
    text: "<speech beside the move>",
    cut: false,
  });
});

test("Realtime · Stop while a question is spoken: Ending at once with participant_stopped; only Ending's commands go out, none of the Design's", () => {
  const sim = stepped();
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<question 1, half>"]);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });

  // Ending stops the question and hangs up; no next step is asked for.
  expect(claims.commands()).toEqual([
    "cancel resp-1",
    "clear output ending:stop_output#1",
    ...releaseCommands,
  ]);
  openai.settle();
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
  expect(sim.deliveries()[0]?.transcript).toStrictEqual([
    {
      role: "agent",
      outputId: "reply-1",
      step: "step-1",
      text: "<question 1, half>",
      cut: true,
    },
  ]);
});

test("Realtime · Stop before OpenAI creates the reply asked for: the reply is cancelled when it is created, which settles Ending's cancel", () => {
  const sim = stepped();
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual(releaseCommands);
  expect(
    sim.stored().lifecycle.attempts.map(({ operation, outputId }) => ({
      operation,
      outputId,
    })),
  ).toStrictEqual([
    { operation: "cancel_reply", outputId: "reply-1" },
    { operation: "settle_last_answer", outputId: null },
    { operation: "discard_later_input", outputId: null },
    { operation: "release_session", outputId: null },
  ]);
  openai.settle();

  expect(claims.commands()).toEqual(["cancel resp-1", "clear output clear.resp-1"]);
  // The reply's creation reports its usage; Ending's other operations settle before its cancel.
  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
});

test("Realtime · Stop before OpenAI creates the reply asked for, and the call ends before it does: the call's end settles Ending's cancel, with no timeout warning", () => {
  const sim = stepped();
  const claims = claim(sim, label, observable);
  goLive(sim);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual(releaseCommands);
  // OpenAI answers each of Ending's operations and never creates the reply.
  feed(
    sim,
    [
      {
        type: "session.updated",
        session: { audio: { input: { turn_detection: null } } },
      },
    ],
    recorded.providerError("ending:settle_last_answer#1", "input_audio_buffer_commit_empty"),
    recorded.inputCleared(),
    recorded.hungUp(),
  );

  expect(sim.stored().lifecycle.phase).toBe("ended");
  expect(
    sim.stored().lifecycle.attempts.map(({ operation, status }) => ({
      operation,
      status,
    })),
  ).toStrictEqual([
    { operation: "cancel_reply", status: "done" },
    { operation: "settle_last_answer", status: "done" },
    { operation: "discard_later_input", status: "done" },
    { operation: "release_session", status: "done" },
  ]);
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
});

test("Realtime · a restart while live ends the Run; a fresh Performer carries out Ending through the stored handle", () => {
  const sim = onRealtime(providerLedDesign, withFarewell);
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  const reply = openai.latest();
  openai.speak(reply, ["<reply, half>"]);
  // The restarted Runtime does not open the side connection again.
  openai.loseSide();
  sim.restart();
  expect(claims.commands()).toEqual(releaseCommands);
  // What the lost session still sends means nothing to the fresh Performer: it sends nothing;
  // only the usage the reply's end reports is filed.
  openai.finish(reply);
  openai.play(reply);
  expect(claims.commands()).toEqual([]);
  openai.settle();

  // Settling the last answer and discarding later input reached no side connection: uncertain,
  // with nothing left to settle. The call is hung up; the side connection was open when the
  // Runtime restarted, so the events it carried meanwhile may be missing, and the restart while
  // live left the final input unsettled.
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: ["provider_observation_gap", "final_input_may_be_incomplete"],
    },
  ]);
});

test("Realtime · a browser that stops reporting its presence ends the live Run with participant_disconnected fifteen seconds after its last report", () => {
  const sim = stepped();
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  firstAnswer(sim, openai);
  expect(claims.commands()).toEqual(firstAnswerCommands);
  sim.advance(10_000 - sim.now());
  sim.presence(null);
  // The last report came at 10 s.
  sim.advance(14_999);
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([]);
  expect(sim.stored().lifecycle.phase).toBe("live");
  sim.advance(1);
  openai.settle();

  // The reply OpenAI started at the answer's end is still being produced: Ending cancels it.
  expect(claims.commands()).toEqual(["cancel resp-2", ...releaseCommands]);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_disconnected", warnings: [] },
  ]);
});

/** The silence limit these scenarios' Starts set: 20 s. */
const silenceLimitMs = 20_000;

/** The Run goes live and its opening is asked for, spoken and played; the participant is silent. */
function silentOpening(sim: RealtimeSimulation, openai: OpenAiFake): void {
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.settle();
}

test("Realtime · with a silence limit set and no participant speech, the live Run ends at the limit with participant_silent, which its result carries", () => {
  const sim = onSteps("not_allowed", silenceLimitMs);
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  silentOpening(sim, openai);
  claims.commands();
  // The limit counts from when the Run went live, at 0.
  sim.advance(silenceLimitMs - 1 - sim.now());
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([]);
  expect(sim.stored().lifecycle.phase).toBe("live");
  sim.advance(1);
  openai.settle();

  // It ends through the normal Ending: the last answer is settled and the call hung up.
  expect(claims.commands()).toEqual(releaseCommands);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_silent", warnings: [] },
  ]);
  expect(sim.stored().lifecycle.end?.cause).toBe("silence_limit");
});

test("Realtime · with a silence limit set, participant speech before the limit keeps the Run live past it, through a later silence, until its time limit", () => {
  const sim = onSteps("not_allowed", silenceLimitMs);
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  silentOpening(sim, openai);
  claims.commands();
  // The participant first speaks 1 s before the limit, then says nothing until well past it.
  sim.advance(silenceLimitMs - 1_000 - sim.now());
  openai.turn("<answer 1>");
  openai.settle();
  // The speech cleared the limit: only the time limit and the presence deadline remain.
  expect(
    sim
      .stored()
      .lifecycle.timers.map((timer) => timer.id)
      .sort(),
  ).toEqual(["PresenceGrace", "TimeLimit"]);
  openai.reply(openai.latest(), ["<question 2>"]);
  openai.settle();
  sim.advance(59_999 - sim.now());
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([]);
  expect(sim.stored().lifecycle.phase).toBe("live");
  sim.advance(1);
  // The time limit closes the Run, as it always has.
  expect(claims.commands()).toEqual(["update closing.0: -, input closed"]);
  expect(sim.stored().lifecycle.phase).toBe("closing");
  expect(sim.stored().lifecycle.end?.reason).toBe("timebox_reached");
});

test("Realtime · with a silence limit set and interruption not allowed, speech over the agent is ignored: it leaves the limit armed, and the Run still ends at it with participant_silent", () => {
  const sim = onSteps("not_allowed", silenceLimitMs);
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  const opening = openai.latest();
  openai.speak(opening, ["<question 1>"]);
  openai.settle();
  // The participant speaks over the opening, which the Run does not allow.
  const item = openai.startSpeaking();
  openai.endTurn(item, "<words over the agent>");
  openai.settle();
  expect(sim.stored().lifecycle.timers.some((timer) => timer.id === "SilenceLimit")).toBe(true);
  openai.finish(opening);
  openai.play(opening);
  openai.settle();
  claims.commands();
  sim.advance(silenceLimitMs - sim.now());
  openai.settle();

  expect(claims.commands()).toEqual(releaseCommands);
  expect(claims.deliveries(summary)).toEqual([
    { outcome: "ended", endReason: "participant_silent", warnings: [] },
  ]);
  expect(sim.stored().lifecycle.end?.cause).toBe("silence_limit");
});

test("Realtime · with a silence limit set and interruption allowed, speech over the agent counts: it clears the limit", () => {
  const sim = onSteps("allowed", silenceLimitMs);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<question 1>"]);
  openai.settle();
  openai.startSpeaking();
  openai.settle();

  expect(sim.stored().lifecycle.timers.some((timer) => timer.id === "SilenceLimit")).toBe(false);
});

test("Realtime · with no silence limit set, a silent Run runs to its time limit, as before", () => {
  const sim = onSteps();
  const claims = claim(sim, label, observable);
  const openai = fakeOpenAi(sim);
  silentOpening(sim, openai);
  claims.commands();
  expect(sim.stored().lifecycle.timers.map((timer) => timer.id)).toEqual([
    "TimeLimit",
    "PresenceGrace",
  ]);
  sim.advance(59_999 - sim.now());
  expect(claims.commands()).toEqual([]);
  expect(claims.deliveries(summary)).toEqual([]);
  expect(sim.stored().lifecycle.phase).toBe("live");
  sim.advance(1);
  // The time limit closes the Run, as it always has.
  expect(claims.commands()).toEqual(["update closing.0: -, input closed"]);
  expect(sim.stored().lifecycle.phase).toBe("closing");
  expect(sim.stored().lifecycle.end?.reason).toBe("timebox_reached");
});
