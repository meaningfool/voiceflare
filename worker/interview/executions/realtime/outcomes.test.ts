import assert from "node:assert/strict";
import { test } from "vitest";
import { questionsDesign } from "../../designs/questions/design.ts";
import { sample } from "../../designs/api/inputSamples.testing.ts";
import { claim, repeated } from "../../run/claims.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  label,
  onRealtime,
  recorded,
  releaseCommands,
  turnWrites,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";
import type { RealtimeRaw } from "./messages.ts";

const questions = () => onRealtime(questionsDesign, sample("questions-interview-input/v1"));

/**
 * The Run goes live and the opening is asked for; OpenAI starts speaking it. What the Run sent so
 * far is claimed: the call, the opening asked for, and a write for each pass that changed the
 * Lifecycle or the Record, the opening's usage report when OpenAI created it among them.
 */
function openingSpoken() {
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

  return { sim, openai, claims };
}

/** The participant answers the opening; OpenAI starts its reply on its own. */
function answered({ openai, claims }: ReturnType<typeof openingSpoken>): void {
  openai.reply(openai.latest(), ["<question 1>"]);
  openai.turn("<answer 1>");
  openai.settle();
  claims.commands([]);
  claims.writes(["usage_reported", "output_ended", ...turnWrites]);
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
  // Package 7 ends the interview for each (#1150).
  const ended = (["failed", "incomplete", "cancelled"] as const).map((status) => {
    const { sim, openai, claims } = openingSpoken();
    feed(sim, recorded.responseDone(openai.latest(), null, status));
    claims.commands(endingCommands);
    claims.writes(["usage_reported", "provider_failure"]);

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

  // The reply the move cut ends failed after Carry out cancelled it.
  const cut = openingSpoken();
  answered(cut);
  const moving = cut.openai.latest();
  cut.openai.speak(moving, ["<speech beside the move>"]);
  cut.openai.call(moving, "next_question");
  cut.claims.commands([
    "answer call-1",
    `cancel ${moving}`,
    `clear output clear.${moving}`,
    "update move-2.0: Sample second question instructions., held",
  ]);
  cut.claims.writes(["output_words_produced", "tool_call"]);
  feed(cut.sim, recorded.responseDone(moving, null, "failed"));
  cut.claims.commands([]);
  cut.claims.writes(["usage_reported"]);

  assert.deepEqual(ending(cut.sim), { phase: "live", reason: null, cause: null });
});

test("S1 · X8 · Realtime · OpenAI refusing a command of the running procedure fails the Run; an error naming no command of it changes nothing", () => {
  const opened = openingSpoken();
  const { sim, openai, claims } = opened;
  answered(opened);
  const moving = openai.latest();
  openai.call(moving, "next_question");
  claims.commands([
    "answer call-1",
    `cancel ${moving}`,
    `clear output clear.${moving}`,
    "update move-2.0: Sample second question instructions., held",
  ]);
  claims.writes(["tool_call"]);
  feed(sim, recorded.providerError("unrelated.1", "invalid_value"));
  claims.commands([]);
  claims.writes([]);
  assert.equal(ending(sim).phase, "live");
  feed(sim, recorded.providerError(lastSent(sim, "session.update"), "invalid_value"));
  // Nothing plays any more: Ending only settles input and hangs up.
  claims.commands(releaseCommands);
  claims.writes(["provider_failure"]);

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
  claims.commands(speaking ? endingCommands.slice(0, -1) : endingCommands);
  claims.writes([...(speaking ? ["participant_started_speaking"] : []), "stop"]);

  const ids = {
    cancel: lastSent(sim, "response.cancel"),
    commit: lastSent(sim, "input_audio_buffer.commit"),
  };

  feed(sim, answers(ids), recorded.cleared(null), recorded.inputCleared(), recorded.hungUp());
  assert.equal(sim.stored().lifecycle.phase, "ended");
  claims.commands(speaking ? ["hang up call-1"] : []);
  claims.writes(writes);
  claims.deliveries(
    ({ outcome, endReason }) => ({ outcome, endReason }),
    [{ outcome: "ended", endReason: "participant_stopped" }],
  );

  return sim.deliveries()[0]?.warnings ?? [];
}

/** Each of Ending's five operations settles. */
const settled = repeated("ending_operation_outcome", 5);

test("D22 · Realtime · Ending settles what OpenAI says there was nothing to do as done; any other refusal, or a failed transcription of the last answer, keeps package 7's warning", () => {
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
  openai.settle();
  claims.commands([
    "answer call-1",
    "cancel resp-2",
    "clear output clear.resp-2",
    "update move-2.0: Sample second question instructions., held",
    "respond move-2.3",
    "update move-2.5: Sample second question instructions., automatic",
  ]);
  claims.writes(["tool_call", ...repeated("usage_reported", 2)]);
  // The move's reply asks the second, last question: next_question moves nowhere there.
  const second = openai.latest();
  openai.call(second, "next_question");
  openai.call(second, "finish_interview");
  // Each call is answered; Questions' finish_interview closes, letting the reply finish (D5).
  claims.commands(["answer call-2", "answer call-3", "update closing.0: -, input closed"]);
  claims.writes(repeated("tool_call", 2));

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
        step: "question-1",
        disposition: "to_design",
      },
      {
        callId: "call-2",
        name: "next_question",
        step: "question-2",
        disposition: "to_design",
      },
      {
        callId: "call-3",
        name: "finish_interview",
        step: "question-2",
        disposition: "to_design",
      },
    ],
  );
  assert.equal(sim.stored().lifecycle.phase, "closing");
});
