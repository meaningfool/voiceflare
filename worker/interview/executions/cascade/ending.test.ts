import assert from "node:assert/strict";
import { test } from "vitest";
import { cascadeResultWarnings } from "../../../providers/cascade/warnings.ts";
import { goodbyeDesign } from "../../designs/goodbye/design.ts";
import { questionsDesign } from "../../designs/questions/design.ts";
import { incompleteReasons } from "../../host/result.ts";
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
  sample,
  type CascadeSimulation,
} from "../../run/cascade.testing.ts";
import { claim, repeated, summary, type Claims } from "../../run/claims.testing.ts";
import { readHandle } from "./handle.ts";
import { cascadeExecution } from "./performer.ts";

const goodbye = () => onCascade(goodbyeDesign, sample("goodbye-interview-input/v1"));
const questions = () => onCascade(questionsDesign, sample("questions-interview-input/v1"));

/** The opening is spoken and has played; the participant answers. */
function firstAnswer(sim: CascadeSimulation): void {
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 1_000));
  sim.advance(1_000);
  feed(sim, recorded.participantTurn(["<answer 1>"]));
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

test("D22 · Cascade · the result warnings Cascade declares are package 7's Cascade warnings, none, and the warning package 7's Runtime gives for a session closed with an answer pending, under the same names", () => {
  // Package 7's Runtime adds session_closed_with_pending_input when the session closes with its
  // active input item set (`reconcileProviderClosureWarnings`); in the core only the Cascade
  // Performer knows the words heard and not settled.
  assert.deepEqual(cascadeExecution.resultWarnings, [
    ...cascadeResultWarnings,
    "session_closed_with_pending_input",
  ]);
});

test("D22 · R12 · D21 · Cascade · after a restart while live, Ending's operations reach no provider and settle as uncertain, the release finds nothing open: the final input may be incomplete, as package 7 warns", () => {
  const sim = goodbye();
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
  answerEndingWithoutSession(sim, before);
  claims.commands(heldCommands);

  claims.writes(repeated("ending_operation_outcome", 3));
  claims.deliveries(summary, [
    { outcome: "failed", endReason: "runtime_failed", warnings: ["final_input_may_be_incomplete"] },
  ]);
  assert.deepEqual(sim.stored().record.finalInput, {
    outcome: "uncertain",
    settlement: "nothing_to_settle",
    timedOut: false,
    commitId: null,
  });
});

test("D22 · R12 · D21 · Cascade · a restart while live with words heard and not settled: the handle keeps their commit, so the session released after the restart closes with that input pending, as package 7's", () => {
  const sim = questions();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<question 2>"]), recorded.delivered("out-2", 2_000));
  sim.advance(1_000);
  claims.commands([
    "synthesize out-2: <question 2>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  claims.writes(["usage_reported", "output_words_produced", "output_text_final"]);
  const session = readHandle(sim.stored().lifecycle.executionHandle)?.sessionId;
  feed(sim, recorded.participantSpeech(["<last words>"]));
  // The handle changes in the pass that files the words' place, which writes anyway.
  claims.writes(["participant_words_heard"]);
  const kept = readHandle(sim.stored().lifecycle.executionHandle);
  const before = sim.commands().length;
  sim.restart();
  claims.commands(settleCommands);
  claims.writes(["restart"]);
  answerEndingWithoutSession(sim, before);
  claims.commands(heldCommands);

  assert.deepEqual(kept, { sessionId: session, heardCommit: "commit-2" });
  claims.writes(repeated("ending_operation_outcome", 3));
  // Package 7, measured at 87e5b04c on its workerd host with its Cascade stand-ins.
  claims.deliveries(summary, [
    {
      outcome: "failed",
      endReason: "runtime_failed",
      warnings: ["final_input_may_be_incomplete", "session_closed_with_pending_input"],
    },
  ]);
  assert.deepEqual(sim.stored().record.finalInput, {
    outcome: "uncertain",
    settlement: null,
    timedOut: false,
    commitId: "commit-2",
  });
});

test("D22 · D21 · Cascade · a restart during the closing ends it with exactly closing_recovery_uncertain, as package 7's", () => {
  const sim = goodbye();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(
    sim,
    recorded.modelReply("out-2", ["<reply>"], [{ callId: "call-1", name: "finish_interview" }]),
  );
  // The closing settles the last answer and lets the reply be spoken to its end (D5).
  claims.commands(["synthesize out-2: <reply>", "speech_input finalize", "finish out-2"]);
  claims.writes(["usage_reported", "output_words_produced", "tool_call", "output_text_final"]);
  assert.equal(sim.stored().lifecycle.phase, "closing");
  const before = sim.commands().length;
  sim.restart();
  claims.commands(settleCommands);
  claims.writes(["restart"]);
  answerEndingWithoutSession(sim, before);
  claims.commands(heldCommands);

  claims.writes(repeated("ending_operation_outcome", 3));
  claims.deliveries(summary, [
    {
      outcome: "ended",
      endReason: "agent_requested_end",
      warnings: ["closing_recovery_uncertain"],
    },
  ]);
});

test("D9 · Cascade · Carry out opens one listening opportunity after each output whose end was delivered, which the browser takes once it played; none before the next output, none once input closed", () => {
  const sim = questions();
  const claims = claim(sim, label);
  goLive(sim);
  claims.commands(["session open", "model respond out-1"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  feed(sim, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 1_000));
  claims.commands([
    "synthesize out-1: <question 1>",
    "finish out-1",
    "listen listening-1 after out-1",
  ]);
  claims.writes(["usage_reported", "output_words_produced", "output_text_final"]);
  sim.advance(1_000);
  feed(sim, recorded.participantTurn(["<answer 1>"]));
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
  // The reply calls next_question: the move cuts it, and the next question follows at once.
  feed(
    sim,
    recorded.modelReply("out-2", ["<reply>"], [{ callId: "call-1", name: "next_question" }]),
  );
  feed(sim, recorded.modelReply("out-3", ["<question 2>"]), recorded.delivered("out-3", 3_000));
  claims.commands([
    "synthesize out-2: <reply>",
    "output cancel out-2",
    "model respond out-3",
    "synthesize out-3: <question 2>",
    "finish out-3",
    "listen listening-2 after out-3",
  ]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "tool_call",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
  ]);
  // The closing closes input: no listening follows the farewell.
  sim.advance(60_000 - sim.now());
  claims.commands(["speech_input finalize"]);
  claims.writes([
    ...repeated("browser_presence_report", 11),
    "timer_fired:lifecycle:TimeLimit",
    "browser_presence_report",
  ]);
  feed(sim, recorded.finalized(), recorded.delivered("run:closing", 63_000));

  claims.commands(["synthesize run:closing: Thank you. Goodbye.", "finish run:closing"]);
  claims.writes(["usage_reported", "output_words_produced", "output_ended"]);
});

test("S5 · Cascade · the Record keeps the final-input evidence: how settling the last answer came out and the commit that settled it", () => {
  const sim = questions();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<question 2>"]), recorded.delivered("out-2", 2_000));
  sim.advance(1_000);
  feed(sim, recorded.participantSpeech(["<last words>"]));
  claims.commands([
    "synthesize out-2: <question 2>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  // The last words heard take their commit's place.
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "participant_words_heard",
  ]);
  const before = sim.commands().length;
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(settleCommands);
  claims.writes(["stop"]);
  answerEnding(sim, before);
  claims.commands(heldCommands);

  // Settling the last answer commits the words heard so far, before Ending's outcomes.
  claims.writes(["participant_text_final", ...repeated("ending_operation_outcome", 3)]);
  claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);

  assert.deepEqual(sim.stored().record.finalInput, {
    outcome: "done",
    settlement: "settled",
    timedOut: false,
    commitId: "commit-2",
  });
  assert.deepEqual(sim.deliveries()[0]?.transcript.at(-1), {
    role: "participant",
    commitId: "commit-2",
    step: "question-1",
    text: "<last words>",
    ignored: false,
  });
});

/**
 * When speech input recognizes the words of the participant's last answer, for a settlement that
 * never answers: not at all, before Stop, or only after Stop, within package 7's quiet second.
 */
type Recognized = "nothing" | "before Stop" | "after Stop";

/**
 * The second question is spoken and has played, and the participant is answering when Stop
 * arrives. Ending settles the last answer, and speech input never answers that finalization; the
 * drivers answer every other operation. What the Run sends is claimed: nothing more until the
 * settlement has an outcome, then the discard and the release it held.
 */
function settlementNeverAnswers(recognized: Recognized) {
  const sim = questions();
  const claims = claim(sim, label);
  firstAnswer(sim);
  claimFirstAnswer(claims);
  feed(sim, recorded.modelReply("out-2", ["<question 2>"]), recorded.delivered("out-2", 2_000));
  sim.advance(1_000);
  feed(sim, recorded.participantSpeech(recognized === "before Stop" ? ["<last words>"] : []));
  claims.commands([
    "synthesize out-2: <question 2>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  claims.writes([
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    ...(recognized === "before Stop" ? ["participant_words_heard"] : []),
  ]);
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  claims.commands(settleCommands);
  claims.writes(["stop"]);
  const endingStartedAt = sim.now();
  const cutoffAt = endingStartedAt + 10_000;
  const before = sim.commands().length;

  if (recognized === "after Stop") {
    sim.advance(500);
    feed(sim, recorded.participantSpeech(["<last words>"]).slice(1));
  }

  const heldAt = (from: number, to: number) => {
    sim.advance(from - sim.now());
    const waiting = sim.commands().length - before;
    sim.advance(to - sim.now());

    return { waiting, sentAt: to - endingStartedAt };
  };

  const held =
    recognized === "nothing"
      ? heldAt(endingStartedAt + 999, endingStartedAt + 1_000)
      : heldAt(endingStartedAt + 8_999, endingStartedAt + 9_000);

  claims.commands(heldCommands);
  claims.writes([
    ...(recognized === "after Stop" ? ["participant_words_heard"] : []),
    "ending_operation_outcome",
  ]);
  answerEnding(sim, before);
  claims.writes(repeated("ending_operation_outcome", 2));
  // Its warnings are compared below.
  claims.deliveries(
    ({ outcome, endReason }) => ({ outcome, endReason }),
    [{ outcome: "ended", endReason: "participant_stopped" }],
  );

  return {
    held,
    endedBeforeCutoff: sim.stored().lifecycle.phase !== "ending" && sim.now() < cutoffAt,
    warnings: sim.deliveries()[0]?.warnings,
    finalInput: sim.stored().record.finalInput,
    transcriptComplete: incompleteReasons(sim.stored().lifecycle, sim.stored().record).length === 0,
    lastWordsKept:
      sim.deliveries()[0]?.transcript.some((entry) => entry.text === "<last words>") ?? false,
  };
}

test("D19 · D22 · X8 · R9 · Cascade · a settlement of the last answer that never answers is bounded as package 7 bounds its final input, with package 7's warnings: with nothing recognized, its quiet second settles nothing; with words recognized, before Stop or within that second, its drain checkpoint releases the session with them pending", () => {
  const recognized = ["nothing", "before Stop", "after Stop"] as const;
  const outcomes = recognized.map(settlementNeverAnswers);

  // Package 7, measured on its real Runtime host with its Cascade stand-ins, the finalization
  // held past Ending: with nothing recognized, the Run ended one second after Stop with no
  // warning; with words recognized (a speech-input stand-in that reports words and never
  // settles), its drain checkpoint released the session, and the Run ended with these two
  // warnings, the words left out of the transcript; Ending's cutoff then ended it, where the
  // core ends once the release answered. Its transcript was complete in the first case and
  // incomplete in the second. Words first recognized within the quiet second make package 7's
  // Runtime hold an answer from then on (`observeFinalInput` in
  // `worker/runtime/conversationObserve.ts`), so they are waited for as words recognized before
  // Stop.
  const pending = {
    held: { waiting: 0, sentAt: 9_000 },
    endedBeforeCutoff: true,
    warnings: ["final_input_may_be_incomplete", "session_closed_with_pending_input"],
    // The settlement names the commit the words took.
    finalInput: { outcome: "failed", settlement: null, timedOut: true, commitId: "commit-2" },
    transcriptComplete: false,
    lastWordsKept: false,
  };

  assert.deepEqual(outcomes, [
    {
      held: { waiting: 0, sentAt: 1_000 },
      endedBeforeCutoff: true,
      warnings: [],
      finalInput: {
        outcome: "done",
        settlement: "nothing_to_settle",
        timedOut: true,
        commitId: null,
      },
      transcriptComplete: true,
      lastWordsKept: false,
    },
    pending,
    pending,
  ]);
});
