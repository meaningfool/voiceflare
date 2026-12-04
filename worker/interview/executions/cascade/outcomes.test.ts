import assert from "node:assert/strict";
import { test } from "vitest";
import { questionsDesign } from "../../designs/questions/design.ts";
import { claim, repeated, summary } from "../../run/claims.testing.ts";
import {
  answerEnding,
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
import type { CascadeRaw } from "./messages.ts";

const questions = () => onCascade(questionsDesign, sample("questions-interview-input/v1"));

/**
 * The opening is spoken and has played. What the Run sent so far is claimed: the session, the
 * opening's request, synthesis and end, the listening after it; a write for each pass that
 * changed the Lifecycle or the Record.
 */
function openingPlayed() {
  const sim = questions();
  const claims = claim(sim, label);
  goLive(sim);
  feed(sim, recorded.modelReply("out-1", ["<question 1>"]), recorded.delivered("out-1", 1_000));
  sim.advance(1_000);
  claims.commands([
    "session open",
    "model respond out-1",
    "synthesize out-1: <question 1>",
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

  return { sim, claims };
}

/** The participant answers; the reply is asked for. */
function answered({ sim, claims }: ReturnType<typeof openingPlayed>): void {
  feed(sim, recorded.participantTurn(["<answer>"]));
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
}

function participantWords(sim: CascadeSimulation): readonly string[] {
  return sim
    .stored()
    .record.transcript.flatMap((entry) => (entry.role === "participant" ? [entry.text] : []));
}

function ending(sim: CascadeSimulation) {
  const { phase, end } = sim.stored().lifecycle;

  return { phase, reason: end?.reason ?? null, cause: end?.cause ?? null };
}

test("S1 · X7 · Cascade · only final text makes a turn: an end of turn with nothing final heard admits none, and a repeated end admits one", () => {
  const { sim, claims } = openingPlayed();
  feed(sim, [
    { driver: "speech_input", type: "speech_started" },
    {
      driver: "speech_input",
      type: "transcript",
      text: "<provisional>",
      final: false,
    },
    { driver: "speech_input", type: "turn_ended" },
  ]);
  assert.deepEqual(participantWords(sim), []);
  claims.commands([]);
  claims.writes([]);
  feed(sim, recorded.participantTurn(["<answer>", " <continued>"]), [
    { driver: "speech_input", type: "turn_ended" },
  ]);

  assert.deepEqual(participantWords(sim), ["<answer> <continued>"]);
  // One turn, so one reply.
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
});

test("S1 · Cascade · a speech-input, model or output failure while live fails the Run; the failure of a reply already cut does not", () => {
  const failures: readonly (readonly CascadeRaw[])[] = [
    [{ driver: "speech_input", type: "failed", code: "stt_failed" }],
    [
      {
        driver: "model",
        type: "failed",
        responseId: "out-2",
        code: "model_failed",
      },
    ],
    [
      {
        driver: "output",
        type: "failed",
        outputId: "out-2",
        code: "tts_failed",
      },
    ],
  ];

  const ends = failures.map((failure) => {
    const opened = openingPlayed();
    answered(opened);
    feed(opened.sim, failure);
    // Ending cancels the reply asked for and settles input; the release waits for the settlement.
    opened.claims.commands(["model cancel out-2", "output cancel out-2", ...settleCommands]);
    opened.claims.writes(["provider_failure"]);

    return ending(opened.sim);
  });

  assert.deepEqual(
    ends.map(({ phase, cause }) => ({ phase, cause })),
    [
      { phase: "ending", cause: "failure: provider_failure: stt_failed" },
      { phase: "ending", cause: "failure: provider_failure: model_failed" },
      { phase: "ending", cause: "failure: provider_failure: tts_failed" },
    ],
  );

  // The reply the move cut fails as its response runs on (D17).
  const cutRun = openingPlayed();
  const cut = cutRun.sim;
  answered(cutRun);
  feed(
    cut,
    recorded.modelReply("out-2", [], [{ callId: "call-1", name: "next_question" }]).slice(0, 1),
  );
  cutRun.claims.commands(["output cancel out-2", "model respond out-3"]);
  cutRun.claims.writes(["usage_reported", "tool_call"]);
  feed(cut, [
    {
      driver: "model",
      type: "failed",
      responseId: "out-2",
      code: "model_failed",
    },
  ]);
  assert.deepEqual(ending(cut), { phase: "live", reason: null, cause: null });
  cutRun.claims.commands([]);
  cutRun.claims.writes([]);
});

test("S1 · Cascade · a model response that fails stops its synthesis at once, and the Record keeps the text it had submitted, marked cut", () => {
  const opened = openingPlayed();
  const { sim, claims } = opened;
  answered(opened);
  feed(sim, recorded.modelReply("out-2", ["<words so far>"]).slice(0, 1));
  claims.commands(["synthesize out-2: <words so far>"]);
  claims.writes(["usage_reported", "output_words_produced"]);
  const before = sim.commands().length;
  feed(sim, [
    {
      driver: "model",
      type: "failed",
      responseId: "out-2",
      code: "model_failed",
    },
  ]);
  claims.commands(["model cancel out-2", "output cancel out-2", ...settleCommands]);
  claims.writes(["provider_failure"]);
  answerEnding(sim, before);
  claims.commands(heldCommands);

  claims.writes(repeated("ending_operation_outcome", 4));
  claims.deliveries(summary, [{ outcome: "failed", endReason: "runtime_failed", warnings: [] }]);

  assert.deepEqual(sim.deliveries()[0]?.transcript.at(-1), {
    role: "interviewer",
    outputId: "out-2",
    step: "question-1",
    text: "<words so far>",
    cut: true,
  });
});

test("S1 · X7 · Cascade · a participant turn is the final pieces joined as the provider gave them and trimmed once, as package 7's turn taking keeps it", () => {
  const { sim, claims } = openingPlayed();
  // Soniox's final tokens carry their own spacing; one ends a word inside another.
  feed(sim, recorded.participantTurn([" I lik", "ed the", " talks. "]));

  assert.deepEqual(participantWords(sim), ["I liked the talks."]);
  claims.commands(["model respond out-2"]);
  claims.writes(["participant_words_heard", "participant_text_final"]);
  // Whitespace alone is no recognized text: the end of turn admits nothing.
  feed(sim, recorded.modelReply("out-2", ["<reply>"]), recorded.delivered("out-2", 3_000));
  sim.advance(2_000);
  claims.commands(["synthesize out-2: <reply>", "finish out-2", "listen listening-2 after out-2"]);
  claims.writes(["usage_reported", "output_words_produced", "output_text_final"]);
  feed(sim, recorded.participantTurn(["  "]));
  assert.deepEqual(participantWords(sim), ["I liked the talks."]);
  claims.commands([]);
  claims.writes([]);
});

test("S1 · Cascade · a response's text items are joined with one space and an item without text adds nothing, as package 7 joins them: synthesis and the Record get the same text", () => {
  const opened = openingPlayed();
  const { sim, claims } = opened;
  answered(opened);
  const item: CascadeRaw = { driver: "model", type: "item_ended", responseId: "out-2" };

  const text = (words: string): CascadeRaw => ({
    driver: "model",
    type: "text",
    responseId: "out-2",
    text: words,
  });

  // A reasoning item with no text before the message: nothing to join yet.
  feed(sim, [item, text("<first>"), item, item, text("<second>"), item]);
  feed(sim, [{ driver: "model", type: "completed", responseId: "out-2" }]);
  feed(sim, recorded.delivered("out-2", 3_000));

  claims.commands([
    "synthesize out-2: <first>",
    "synthesize out-2:  <second>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  claims.writes(["usage_reported", "output_words_produced", "output_text_final"]);
  assert.deepEqual(sim.stored().record.transcript.at(-1), {
    role: "interviewer",
    outputId: "out-2",
    step: "question-1",
    text: "<first> <second>",
    cut: false,
  });
});

test("S1 · Cascade · the browser closing its media attachment while live ends the Run as runtime_failed; once Ending sent its operations it changes nothing", () => {
  const detached: CascadeRaw = { driver: "session", type: "detached" };
  const live = openingPlayed();
  feed(live.sim, [detached]);
  live.claims.commands(settleCommands);
  // The close reports first that what was still unreported is unknown.
  live.claims.writes(["usage_reported", "connection_lost"]);
  assert.deepEqual(ending(live.sim), {
    phase: "ending",
    reason: "runtime_failed",
    cause: "failure: connection_lost",
  });

  const stopped = openingPlayed();
  const before = stopped.sim.commands().length;
  stopped.sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  stopped.claims.commands(settleCommands);
  stopped.claims.writes(["stop"]);
  feed(stopped.sim, [detached]);
  stopped.claims.commands([]);
  stopped.claims.writes([]);
  answerEnding(stopped.sim, before);
  stopped.claims.commands(heldCommands);

  stopped.claims.writes(repeated("ending_operation_outcome", 3));
  stopped.claims.deliveries(summary, [
    { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  ]);
});
