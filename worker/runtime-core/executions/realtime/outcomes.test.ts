import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { claim, repeated } from "../../run/claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  onSteps,
  recorded,
  releaseCommands,
  turnWrites,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";
import type { Interruption } from "../contract/interruption.ts";
import type { RealtimeRaw } from "./messages.ts";

/**
 * The Run goes live and the opening is asked for; OpenAI starts speaking it. What the Run sent so
 * far is claimed: the call, the opening asked for, and a write for each pass that changed the
 * Lifecycle or the Record, the opening's usage report when OpenAI created it among them.
 */
function openingSpoken(interruption: Interruption = "not_allowed") {
  const sim = onSteps(interruption);
  const claims = claim(sim, label);
  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.speak(openai.latest(), ["<question 1, half>"]);
  expect(claims.commands()).toEqual(["call create", "respond reply-1.3"]);
  expect(claims.writes()).toEqual([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
  ]);

  return { sim, openai, claims };
}

/** The participant answers the opening; OpenAI starts its reply on its own. */
function answered({ openai, claims }: ReturnType<typeof openingSpoken>): void {
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn("<answer 1>");
  openai.settle();
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual(["usage_reported", "output_ended", ...turnWrites]);
}

/** Ending while the opening is spoken: it stops the opening, then settles input and hangs up. */
const endingCommands = ["cancel resp-1", "clear output ending:stop_output#1", ...releaseCommands];

function ending(sim: RealtimeSimulation) {
  const { phase, end } = sim.stored().lifecycle;

  return { phase, reason: end?.reason ?? null, cause: end?.cause ?? null };
}

/** The event id of the last client event of this type that Carry out sent. */
function lastSent(sim: RealtimeSimulation, type: string): string {
  const found = sim
    .commands()
    .findLast((command) => command.driver === "side" && command.event.type === type);

  if (found?.driver !== "side") throw new Error(`no ${type} sent`);

  return found.event.event_id;
}

test("S1 · Realtime · a reply OpenAI ends failed, incomplete or cancelled on its own fails the Run; one already cut ends nothing", () => {
  // Each ends the conversation (#1150).
  const ended = (["failed", "incomplete", "cancelled"] as const).map((status) => {
    const { sim, openai, claims } = openingSpoken();
    feed(sim, recorded.responseDone(openai.latest(), null, status));
    expect(claims.commands()).toEqual(endingCommands);
    expect(claims.writes()).toEqual(["usage_reported", "provider_failure"]);

    return ending(sim);
  });

  assert.deepEqual(ended, [
    {
      phase: "ending",
      reason: "runtime_failed",
      cause: "failure: provider_failure: response_failed",
    },
    {
      phase: "ending",
      reason: "runtime_failed",
      cause: "failure: provider_failure: response_incomplete",
    },
    {
      phase: "ending",
      reason: "runtime_failed",
      cause: "failure: provider_failure: response_cancelled",
    },
  ]);

  // A reply cut by speech over it, interruption allowed, ends failed after Carry out cancelled it.
  const cut = openingSpoken("allowed");
  answered(cut);
  const reply = cut.openai.latest();
  cut.openai.speak(reply, ["<reply so far>"]);
  cut.openai.startSpeaking();
  expect(cut.claims.commands()).toEqual([`cancel ${reply}`, `clear output clear.${reply}`]);
  expect(cut.claims.writes()).toEqual(["output_words_produced", "participant_started_speaking"]);
  feed(cut.sim, recorded.responseDone(reply, null, "failed"));
  expect(cut.claims.commands()).toEqual([]);
  expect(cut.claims.writes()).toEqual(["usage_reported"]);

  assert.deepEqual(ending(cut.sim), { phase: "live", reason: null, cause: null });
});

test("S1 · X8 · Realtime · OpenAI refusing a command of the running procedure fails the Run; an error naming no command of it changes nothing", () => {
  const opened = openingSpoken();
  const { sim, openai, claims } = opened;
  answered(opened);
  const moving = openai.latest();
  openai.call(moving, "next_question");
  openai.finish(moving);
  expect(claims.commands()).toEqual(["answer call-1", "update reply-2.1: <step 2>, automatic"]);
  expect(claims.writes()).toEqual(["tool_call", "usage_reported", "output_ended"]);
  feed(sim, recorded.providerError("unrelated.1", "invalid_value"));
  expect(claims.commands()).toEqual([]);
  expect(claims.writes()).toEqual([]);
  assert.equal(ending(sim).phase, "live");
  feed(sim, recorded.providerError(lastSent(sim, "session.update"), "invalid_value"));
  // Nothing plays any more: Ending only settles input and hangs up.
  expect(claims.commands()).toEqual(releaseCommands);
  expect(claims.writes()).toEqual(["provider_failure"]);

  assert.deepEqual(ending(sim), {
    phase: "ending",
    reason: "runtime_failed",
    cause: "failure: provider_failure: invalid_value",
  });
});

/**
 * Stop while the opening is spoken, after the participant started speaking over it when
 * `speaking`; OpenAI then answers Ending's commands as given, and those answers make `writes`.
 * Speech started holds the hang-up until the last answer settles.
 */
function warningsAfterStop(
  answers: (ids: Readonly<{ cancel: string; commit: string }>) => readonly RealtimeRaw[],
  writes: readonly string[],
  speaking = false,
): readonly string[] {
  const { sim, claims } = openingSpoken();

  if (speaking) feed(sim, recorded.speechStarted("item-last"));
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  expect(claims.commands()).toEqual(speaking ? endingCommands.slice(0, -1) : endingCommands);
  expect(claims.writes()).toEqual([...(speaking ? ["participant_started_speaking"] : []), "stop"]);

  const ids = {
    cancel: lastSent(sim, "response.cancel"),
    commit: lastSent(sim, "input_audio_buffer.commit"),
  };

  feed(sim, answers(ids), recorded.cleared(null), recorded.inputCleared(), recorded.hungUp());
  assert.equal(sim.stored().lifecycle.phase, "ended");
  expect(claims.commands()).toEqual(speaking ? ["hang up call-1"] : []);
  expect(claims.writes()).toEqual(writes);
  expect(claims.deliveries(({ outcome, endReason }) => ({ outcome, endReason }))).toEqual([
    { outcome: "ended", endReason: "participant_stopped" },
  ]);

  return sim.deliveries()[0]?.warnings ?? [];
}

/** Each of Ending's five operations settles. */
const settled = repeated("ending_operation_outcome", 5);

test("D22 · Realtime · Ending settles what OpenAI says there was nothing to do as done; any other refusal, or a failed transcription of the last answer, keeps its warning", () => {
  const nothingToDo = warningsAfterStop(
    ({ cancel, commit }) => [
      ...recorded.providerError(cancel, "response_cancel_not_active"),
      ...recorded.providerError(commit, "input_audio_buffer_commit_empty"),
    ],
    settled,
  );

  const refused = warningsAfterStop(
    ({ cancel, commit }) => [
      ...recorded.providerError(cancel, "invalid_value"),
      ...recorded.providerError(commit, "invalid_value"),
    ],
    settled,
  );

  // The last answer, spoken before Stop: its item reports its usage when committed and when its
  // transcription fails; the Record keeps that it came back with no words.
  const untranscribed = warningsAfterStop(
    ({ cancel }) => [
      ...recorded.providerError(cancel, "response_cancel_not_active"),
      ...recorded.committed("item-last"),
      ...recorded.transcriptionFailed("item-last"),
    ],
    [
      "ending_operation_outcome",
      "usage_reported",
      "participant_turn_ended",
      "usage_reported",
      "participant_text_final",
      ...repeated("ending_operation_outcome", 4),
    ],
    true,
  );

  assert.deepEqual(
    { nothingToDo, refused, untranscribed },
    {
      nothingToDo: [],
      refused: ["post_end_output_leaked", "final_input_may_be_incomplete"],
      untranscribed: ["participant_transcription_failed"],
    },
  );
});

test("X4 · S5 · Realtime · each tool call is recorded once, under the step of the reply that made it", () => {
  const opened = openingSpoken();
  const { sim, openai, claims } = opened;
  answered(opened);
  openai.call(openai.latest(), "next_question");
  openai.finish(openai.latest());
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
  // The move's reply starts from the second, last step: a tool it does not offer is recorded
  // only; its next_question closes, letting the reply finish (D5).
  const second = openai.latest();
  openai.call(second, "finish");
  openai.call(second, "next_question");
  expect(claims.commands()).toEqual([
    "answer call-2",
    "answer call-3",
    "update closing.0: -, input closed",
  ]);
  expect(claims.writes()).toEqual(repeated("tool_call", 2));

  assert.deepEqual(
    sim.stored().record.toolCalls.map(({ callId, name, step, disposition }) => ({
      callId,
      name,
      step,
      disposition,
    })),
    [
      {
        callId: "call-1",
        name: "next_question",
        step: "step-1",
        disposition: "to_design",
      },
      {
        callId: "call-2",
        name: "finish",
        step: "step-2",
        disposition: "not_offered",
      },
      {
        callId: "call-3",
        name: "next_question",
        step: "step-2",
        disposition: "to_design",
      },
    ],
  );
  assert.equal(sim.stored().lifecycle.phase, "closing");
});
