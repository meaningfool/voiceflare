import assert from "node:assert/strict";
import { test } from "vitest";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import { withFarewell, withoutFarewell } from "../../designs/api/inputSamples.testing.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  labelsSince,
  onRealtime,
  recorded,
  type OpenAiFake,
  type RealtimeSimulation,
} from "../../run/realtime.testing.ts";
import type { RealtimeRaw } from "./messages.ts";

// #10: OpenAI's Realtime WebRTC call clears the audio playing when it hears speech, even with
// `interrupt_response` off, and truncates the reply's item at what had played (voice run
// 47372052765). The Runtime does not fight it; Translate reports the output cut, and the Record
// marks it cut with the text it had then, which nothing from the reply changes afterwards.

const interruptible = () => onRealtime(providerLedDesign, withFarewell, "allowed");
const notAllowed = () => onRealtime(providerLedDesign, withFarewell);
const notAllowedWithoutFarewell = () => onRealtime(providerLedDesign, withoutFarewell);

/** The item OpenAI adds to the reply's response, the one it truncates. */
const replyItem = "item-reply";

/**
 * The Run goes live, the opening plays, the participant answers, and OpenAI's reply to the answer
 * speaks its first words, its audio playing: the reply OpenAI then cuts.
 */
function replyPlaying(sim: RealtimeSimulation, openai: OpenAiFake): string {
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question>"]);
  openai.turn("<answer>");
  const reply = openai.latest();
  feed(sim, recorded.outputItemAdded(reply, replyItem));
  openai.speak(reply, ["<heard part>"]);

  return reply;
}

/** What the reply still sends once cut: more text, its transcript's end, its response's end. */
function replyGoesOn(sim: RealtimeSimulation, reply: string): void {
  feed(
    sim,
    [{ type: "response.output_audio_transcript.delta", response_id: reply, delta: " <unheard>" }],
    recorded.responseDone(reply, "<heard part> <unheard>"),
  );
}

/** The interviewer's entries in the Record, as the transcript delivers them. */
function agentEntries(sim: RealtimeSimulation) {
  return sim
    .stored()
    .record.transcript.flatMap((entry) =>
      entry.role === "agent"
        ? [{ outputId: entry.outputId, text: entry.text, cut: entry.cut }]
        : [],
    );
}

/** The participant's entries in the Record: their words and whether they counted. */
function participantEntries(sim: RealtimeSimulation) {
  return sim
    .stored()
    .record.transcript.flatMap((entry) =>
      entry.role === "participant" ? [{ text: entry.text, ignored: entry.ignored }] : [],
    );
}

/** How many passes handled an output the provider cut. */
function providerCuts(sim: RealtimeSimulation): number {
  return sim.passes().filter((pass) => pass.report.event === "output_cut").length;
}

test("#10 · X3 · D9 · Realtime · interruption not allowed: OpenAI clears and truncates the reply on leaked speech before its end; the Record marks it cut with the text it had then, no later text or end of the reply changes that, the leaked speech counts as no turn, and nothing is sent for the cut", () => {
  const sim = notAllowed();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  const commands = sim.commands().length;

  const leak = openai.startSpeaking("<leaked words>");
  feed(sim, recorded.clearedOnSpeech(reply, replyItem, 4_340));
  assert.deepEqual(labelsSince(sim, commands), []);
  assert.equal(providerCuts(sim), 1);
  assert.deepEqual(agentEntries(sim).at(-1), {
    outputId: reply,
    text: "<heard part>",
    cut: true,
  });

  replyGoesOn(sim, reply);
  openai.endTurn(leak, "<leaked words>");
  openai.settle();
  const started = openai.latest();
  assert.notEqual(started, reply);
  // The reply OpenAI starts from the leak is cancelled before it is heard; the cut reply is not
  // touched, and the leak leaves OpenAI's conversation.
  assert.deepEqual(labelsSince(sim, commands), [
    `cancel ${started}`,
    `clear output clear.${started}`,
    `delete ${leak}`,
  ]);
  assert.equal(providerCuts(sim), 1);

  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  openai.settle();
  const delivered = sim.deliveries()[0];
  assert.notEqual(delivered, undefined);
  assert.deepEqual(
    delivered?.transcript.map((entry) =>
      entry.role === "agent"
        ? { role: entry.role, text: entry.text, cut: entry.cut }
        : { role: entry.role, text: entry.text, ignored: entry.ignored },
    ),
    [
      { role: "agent", text: "<question>", cut: false },
      { role: "participant", text: "<answer>", ignored: false },
      { role: "agent", text: "<heard part>", cut: true },
      { role: "participant", text: "<leaked words>", ignored: true },
    ],
  );
  assert.deepEqual(
    participantEntries(sim).filter((entry) => !entry.ignored),
    [{ text: "<answer>", ignored: false }],
  );
});

test.each([
  [
    "a truncation alone, of the item OpenAI added to the reply",
    recorded.truncated(replyItem, 4_340),
  ],
  [
    "a truncation of an item OpenAI never named, the output playing",
    recorded.truncated("item-x", 0),
  ],
  ["a clear that names no response, the output playing", recorded.cleared(null)],
  ["a truncation that names no end, of the reply's item", recorded.truncated(replyItem, null)],
] satisfies readonly (readonly [string, readonly RealtimeRaw[]])[])(
  "#10 · X3 · Realtime · OpenAI cutting the reply before its end with %s marks it cut, and its later text and end leave it so",
  (_case, cut) => {
    const sim = notAllowed();
    const openai = fakeOpenAi(sim);
    const reply = replyPlaying(sim, openai);
    const commands = sim.commands().length;

    feed(sim, cut);
    replyGoesOn(sim, reply);
    feed(sim, recorded.played(reply));

    assert.equal(providerCuts(sim), 1);
    assert.deepEqual(labelsSince(sim, commands), []);
    assert.deepEqual(agentEntries(sim), [
      { outputId: "reply-1", text: "<question>", cut: false },
      { outputId: reply, text: "<heard part>", cut: true },
    ]);
  },
);

test("#10 · X3 · Realtime · a clear or truncation of a reply that already played, or of none, cuts nothing", () => {
  const sim = notAllowed();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  replyGoesOn(sim, reply);
  feed(sim, recorded.played(reply));
  feed(sim, recorded.clearedOnSpeech(reply, replyItem, 4_340), recorded.cleared(null));
  feed(sim, recorded.cleared("resp-unknown"), recorded.truncated("item-unknown", 10));

  assert.equal(providerCuts(sim), 0);
  assert.deepEqual(agentEntries(sim).at(-1), {
    outputId: reply,
    text: "<heard part> <unheard>",
    cut: false,
  });
});

test("#10 · X3 · Realtime · interruption allowed: the reply Carry out cut on speech is cut once; OpenAI's own clear and truncation that follow change nothing", () => {
  const sim = interruptible();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  const commands = sim.commands().length;

  openai.startSpeaking("<words over the reply>");
  assert.deepEqual(labelsSince(sim, commands), [`cancel ${reply}`, `clear output clear.${reply}`]);
  feed(sim, recorded.clearedOnSpeech(reply, replyItem, 4_340));
  openai.settle();
  replyGoesOn(sim, reply);

  assert.equal(providerCuts(sim), 0);
  assert.deepEqual(agentEntries(sim).at(-1), {
    outputId: reply,
    text: "<heard part>",
    cut: true,
  });
});

test("#10 · X9 · Realtime · the clear and truncation that answer Ending's stop are no provider cut: Ending cut the reply playing", () => {
  const sim = notAllowed();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  const commands = sim.commands().length;

  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  assert.deepEqual(labelsSince(sim, commands).slice(0, 2), [
    `cancel ${reply}`,
    "clear output ending:stop_output#1",
  ]);
  openai.settle();
  feed(sim, recorded.truncated(replyItem, 4_340));

  assert.equal(providerCuts(sim), 0);
  assert.deepEqual(sim.deliveries()[0]?.transcript.at(-1), {
    role: "agent",
    outputId: reply,
    step: "conversation",
    text: "<heard part>",
    cut: true,
  });
});

test("#10 · X6 · D5 · Realtime · a closing waiting for the reply in flight goes on to its farewell once OpenAI cuts that reply", () => {
  const sim = notAllowed();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  // The reply is produced whole; its audio still plays when the time limit is reached.
  replyGoesOn(sim, reply);
  sim.advance(60_000 - sim.now());
  openai.settle();
  const waiting = sim.commands().length;
  // The closing has closed input and waits for the reply to finish playing.
  assert.equal(labelsSince(sim, 0).includes("update closing.0: -, input closed"), true);
  assert.equal(
    labelsSince(sim, 0).some((label) => label.startsWith("respond closing")),
    false,
  );

  feed(sim, recorded.clearedOnSpeech(reply, replyItem, 4_340));

  assert.deepEqual(
    labelsSince(sim, waiting).map((label) => label.split(":")[0]),
    ["respond closing.5"],
  );
  assert.deepEqual(agentEntries(sim).at(-1), {
    outputId: reply,
    text: "<heard part> <unheard>",
    cut: true,
  });
});

test("#26 · D5 · Realtime · a provider cut of a no-farewell retained reply in closing leaves closing immediately with agent_output_not_fully_delivered instead of stalling until ClosingCutoff", () => {
  const sim = notAllowedWithoutFarewell();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  // The reply is still playing when the time limit enters a no-farewell closing: it is the final output.
  sim.advance(60_000 - sim.now());
  openai.settle();
  assert.equal(sim.stored().lifecycle.phase, "closing");
  assert.equal(sim.stored().lifecycle.finalOutput?.outputId, reply);
  const cutAt = sim.now();

  feed(sim, recorded.clearedOnSpeech(reply, replyItem, 4_340));

  assert.equal(sim.stored().lifecycle.phase, "ending");
  assert.equal(sim.now(), cutAt);
  openai.settle();
  assert.deepEqual(
    sim.deliveries().map(({ endReason, warnings, transcript }) => ({
      endReason,
      warnings,
      last: transcript.at(-1),
    })),
    [
      {
        endReason: "timebox_reached",
        warnings: ["agent_output_not_fully_delivered"],
        last: {
          role: "agent",
          outputId: reply,
          step: "conversation",
          text: "<heard part>",
          cut: true,
        },
      },
    ],
  );
});

test("#26 · D5 · Realtime · a provider cut of the closing farewell leaves closing immediately with closing_interrupted instead of stalling until ClosingCutoff", () => {
  const sim = notAllowed();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  replyGoesOn(sim, reply);
  feed(sim, recorded.played(reply));
  sim.advance(60_000 - sim.now());
  openai.settle();
  const farewell = openai.latest();
  assert.notEqual(farewell, reply);
  feed(sim, recorded.outputItemAdded(farewell, "item-farewell"));
  openai.speak(farewell, ["Thank you."]);
  assert.equal(sim.stored().lifecycle.phase, "closing");
  const cutAt = sim.now();

  feed(sim, recorded.clearedOnSpeech(farewell, "item-farewell", 1_200));

  assert.equal(sim.stored().lifecycle.phase, "ending");
  assert.equal(sim.now(), cutAt);
  openai.settle();
  assert.deepEqual(
    sim.deliveries().map(({ endReason, warnings, transcript }) => ({
      endReason,
      warnings,
      last: transcript.at(-1),
    })),
    [
      {
        endReason: "timebox_reached",
        warnings: ["closing_interrupted"],
        last: {
          role: "agent",
          outputId: "run:closing",
          step: "closing",
          text: "Thank you.",
          cut: true,
        },
      },
    ],
  );
});

test("#26 · X3 · Realtime · conversation.item.truncated without output_audio_buffer.cleared clears output.audio so unexpected follow-up replies still get output_audio_buffer.clear and Ending sends no stop_output", () => {
  const sim = notAllowed();
  const openai = fakeOpenAi(sim);
  const reply = replyPlaying(sim, openai);
  const commands = sim.commands().length;

  const leak = openai.startSpeaking("<leaked words>");
  // OpenAI sends only conversation.item.truncated, without a preceding output_audio_buffer.cleared.
  feed(sim, recorded.truncated(replyItem, 4_340));
  assert.deepEqual(labelsSince(sim, commands), []);

  replyGoesOn(sim, reply);
  openai.endTurn(leak, "<leaked words>");
  openai.settle();
  const followUp = openai.latest();
  assert.notEqual(followUp, reply);
  // The truncated reply no longer counts as playing, so the unexpected follow-up still gets cleared.
  assert.deepEqual(labelsSince(sim, commands), [
    `cancel ${followUp}`,
    `clear output clear.${followUp}`,
    `delete ${leak}`,
  ]);

  const beforeStop = sim.commands().length;
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
  openai.settle();
  // Ending does not send an unnecessary stop_output for the already-truncated reply.
  assert.equal(
    labelsSince(sim, beforeStop).some((label) =>
      label.startsWith("clear output ending:stop_output"),
    ),
    false,
  );
});
