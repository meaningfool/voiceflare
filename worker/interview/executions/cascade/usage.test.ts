import assert from "node:assert/strict";
import { test } from "vitest";
import { expectedUsage, settledUsage } from "../../../providers/cascade/usage.ts";
import {
  applyRuntimeUsageEvidence,
  createRuntimeUsageAccounting,
  sealRuntimeUsage,
  type ConversationUsageEvidence,
} from "../../../runtime/runtimeUsage.ts";
import { goodbyeDesign } from "../../designs/goodbye/design.ts";
import { timerAt } from "../../lifecycle/lifecycle.ts";
import { questionsDesign } from "../../designs/questions/design.ts";
import { sealUsage } from "../../record/usage.ts";
import {
  answerEnding,
  feed,
  goLive,
  label,
  onCascade,
  recorded,
  sample,
  settleCommands,
} from "../../run/cascade.testing.ts";
import { claim, repeated, summary } from "../../run/claims.testing.ts";
import type { CascadeRaw } from "./messages.ts";

const { languageModel, speechInput, speechOutput } = recorded.providers;

/**
 * One output asking the model: its first words, the model's account if any, the model's end,
 * then its delivery, the output driver's account coming before the delivered end.
 */
function spokenOutput(
  outputId: string,
  account: Readonly<{ inputTokens: number; outputTokens: number }> | null,
  synthesized: Readonly<{ characters: number; audioMs: number }>,
): readonly CascadeRaw[] {
  const [started, stopped] = recorded.delivered(outputId, 0);

  return [
    ...recorded.modelReply(outputId, ["<words>"]).slice(0, 1),
    ...(account === null
      ? []
      : recorded.modelUsage(outputId, account.inputTokens, account.outputTokens)),
    ...recorded.modelReply(outputId, []),
    ...(started === undefined ? [] : [started]),
    ...recorded.outputUsage(outputId, synthesized.characters, synthesized.audioMs),
    ...(stopped === undefined ? [] : [stopped]),
  ];
}

/** What package 7's Cascade turn taking reports for the same output (`turnTaking.ts`). */
function package7Output(
  outputId: string,
  account: Readonly<{ inputTokens: number; outputTokens: number }> | null,
  synthesized: Readonly<{ characters: number; audioMs: number }>,
): readonly ConversationUsageEvidence[] {
  return [
    expectedUsage("language_model", outputId),
    expectedUsage("text_to_speech", outputId),
    settledUsage(
      "language_model",
      outputId,
      account === null
        ? null
        : {
            ...languageModel,
            quantities: { input_text: account.inputTokens, output_text: account.outputTokens },
          },
    ),
    settledUsage("text_to_speech", outputId, {
      ...speechOutput,
      quantities: { input_text: synthesized.characters, output_audio: synthesized.audioMs },
    }),
  ];
}

function package7Usage(evidence: readonly ConversationUsageEvidence[]) {
  return sealRuntimeUsage(applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), evidence));
}

/**
 * The opening, a listening opportunity and the participant's answer, then the next reply. What
 * the Run sent is claimed: each output's request, synthesis and end, and the listening after it;
 * a write for each pass that changed the Lifecycle or the Record, a usage report among them for
 * each output's two accounts and the listening opportunity's two.
 */
function conversation(reply: Readonly<{ inputTokens: number; outputTokens: number }> | null) {
  const sim = onCascade(goodbyeDesign, sample("goodbye-interview-input/v1"));
  const claims = claim(sim, label);
  goLive(sim);
  feed(
    sim,
    spokenOutput(
      "out-1",
      { inputTokens: 120, outputTokens: 30 },
      { characters: 12, audioMs: 1_500 },
    ),
    recorded.listening("listening-1"),
    // The opportunity closes at the turn's end: its usage comes before the words it closed on.
    recorded.participantSpeech(["<answer>"]),
    recorded.listeningUsage("listening-1", 2_300),
    [{ driver: "speech_input", type: "turn_ended" }],
    spokenOutput("out-2", reply, { characters: 9, audioMs: 900 }),
  );
  claims.commands([
    "session open",
    "model respond out-1",
    "synthesize out-1: <words>",
    "finish out-1",
    "listen listening-1 after out-1",
    "model respond out-2",
    "synthesize out-2: <words>",
    "finish out-2",
    "listen listening-2 after out-2",
  ]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "usage_reported",
    "usage_reported",
    "participant_words_heard",
    "usage_reported",
    "participant_text_final",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "usage_reported",
  ]);

  return { sim, claims };
}

function package7Conversation(
  reply: Readonly<{ inputTokens: number; outputTokens: number }> | null,
) {
  return package7Usage([
    ...package7Output(
      "out-1",
      { inputTokens: 120, outputTokens: 30 },
      { characters: 12, audioMs: 1_500 },
    ),
    expectedUsage("speech_to_text", "listening-1"),
    settledUsage("speech_to_text", "listening-1", {
      ...speechInput,
      quantities: { input_audio: 2_300 },
    }),
    ...package7Output("out-2", reply, { characters: 9, audioMs: 900 }),
  ]);
}

test("D29 · Cascade · each output reports its model's and its synthesis's usage, each listening opportunity its speech input's, and for the same accounts the usage equals package 7's", () => {
  const { sim } = conversation({ inputTokens: 200, outputTokens: 40 });
  const usage = sealUsage(sim.stored().record.usage);

  assert.deepEqual(usage, package7Conversation({ inputTokens: 200, outputTokens: 40 }));
  assert.equal(usage.completeness, "complete");
  assert.deepEqual(
    usage.observations.map(({ componentRole, measure, quantity }) => [
      componentRole,
      measure,
      quantity,
    ]),
    [
      ["language_model", "input_text", 320],
      ["language_model", "output_text", 70],
      ["speech_to_text", "input_audio", 2_300],
      ["text_to_speech", "input_text", 21],
      ["text_to_speech", "output_audio", 2_400],
    ],
  );
});

test("D29 · Cascade · a response the model gave no account of leaves the usage incomplete, as package 7's", () => {
  const { sim } = conversation(null);
  const usage = sealUsage(sim.stored().record.usage);

  assert.deepEqual(usage, package7Conversation(null));
  assert.equal(usage.completeness, "incomplete");
});

test("D29 · Cascade · a session that closes while live, or a restart, may leave usage unreported: the usage is incomplete", () => {
  const { sim: closed, claims: closedClaims } = conversation({
    inputTokens: 200,
    outputTokens: 40,
  });

  feed(closed, [{ driver: "session", type: "closed" }]);
  closedClaims.commands(settleCommands);
  // The close reports first that what was still unreported is unknown.
  closedClaims.writes(["usage_reported", "connection_lost"]);

  const { sim: restarted, claims: restartedClaims } = conversation({
    inputTokens: 200,
    outputTokens: 40,
  });

  restarted.restart();
  restartedClaims.commands(settleCommands);
  restartedClaims.writes(["restart"]);

  assert.deepEqual(
    [closed, restarted].map((sim) => sealUsage(sim.stored().record.usage).completeness),
    ["incomplete", "incomplete"],
  );
});

/**
 * A Questions move (D17) on Cascade: the reply to the answer calls `next_question` after its
 * first words, and the next question is asked at once. The cut reply's response runs on to its
 * end; the output driver settles its synthesis once it cancelled the output, and the model gives
 * its account and its end, in the order given. What the Run sent is claimed: the move cuts the
 * reply's speech, not its response, so no model cancel goes out.
 */
function questionsMove(order: "synthesis first" | "model first") {
  const sim = onCascade(questionsDesign, sample("questions-interview-input/v1"));
  const claims = claim(sim, label);
  goLive(sim);
  feed(
    sim,
    spokenOutput(
      "out-1",
      { inputTokens: 120, outputTokens: 30 },
      { characters: 12, audioMs: 1_500 },
    ),
    recorded.listening("listening-1"),
    recorded.participantSpeech(["<answer>"]),
    recorded.listeningUsage("listening-1", 2_300),
    [{ driver: "speech_input", type: "turn_ended" }],
    recorded.modelReply("out-2", ["<words>"]).slice(0, 1),
    recorded.modelReply("out-2", [], [{ callId: "call-1", name: "next_question" }]).slice(0, 1),
  );
  const synthesis = recorded.outputUsage("out-2", 7, 400);
  const model = [...recorded.modelUsage("out-2", 210, 25), ...recorded.modelReply("out-2", [])];
  feed(sim, ...(order === "synthesis first" ? [synthesis, model] : [model, synthesis]));
  feed(
    sim,
    spokenOutput("out-3", { inputTokens: 230, outputTokens: 20 }, { characters: 9, audioMs: 900 }),
  );
  claims.commands([
    "session open",
    "model respond out-1",
    "synthesize out-1: <words>",
    "finish out-1",
    "listen listening-1 after out-1",
    "model respond out-2",
    "synthesize out-2: <words>",
    "output cancel out-2",
    "model respond out-3",
    "synthesize out-3: <words>",
    "finish out-3",
    "listen listening-2 after out-3",
  ]);
  claims.writes([
    "start",
    "execution_connected",
    "browser_audio_ready",
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "usage_reported",
    "usage_reported",
    "participant_words_heard",
    "usage_reported",
    "participant_text_final",
    "usage_reported",
    "output_words_produced",
    "tool_call",
    // Synthesis first settles the two accounts apart: the model's at the response's end.
    ...repeated("usage_reported", order === "synthesis first" ? 2 : 1),
    "usage_reported",
    "output_words_produced",
    "output_text_final",
    "usage_reported",
  ]);

  return sim;
}

test("D17 · D29 · Cascade · a Questions move cuts the speech beside next_question but lets its model response run on: that response's usage is reported and, for the same accounts, the usage equals package 7's, whichever settles first", () => {
  const package7 = package7Usage([
    ...package7Output(
      "out-1",
      { inputTokens: 120, outputTokens: 30 },
      { characters: 12, audioMs: 1_500 },
    ),
    expectedUsage("speech_to_text", "listening-1"),
    settledUsage("speech_to_text", "listening-1", {
      ...speechInput,
      quantities: { input_audio: 2_300 },
    }),
    // Package 7 moves once the reply's response completed, so its account is in.
    ...package7Output(
      "out-2",
      { inputTokens: 210, outputTokens: 25 },
      { characters: 7, audioMs: 400 },
    ),
    ...package7Output(
      "out-3",
      { inputTokens: 230, outputTokens: 20 },
      { characters: 9, audioMs: 900 },
    ),
  ]);

  const usages = (["synthesis first", "model first"] as const).map((order) =>
    sealUsage(questionsMove(order).stored().record.usage),
  );

  assert.deepEqual(usages, [package7, package7]);
  assert.equal(package7.completeness, "complete");
});

/** What cuts the reply in flight as the closing starts, or as the Run ends. */
type Cause = "finish_interview" | "the time limit" | "Stop";

/** When the model gives its account of the cut reply's response. */
type AccountAt = "before the cut" | "at the response's end";

/**
 * Goodbye on Cascade: the reply to the participant's answer has said its first words when the
 * interview ends, by the closing its own `finish_interview` call asks for, by the closing the
 * time limit asks for, or by Ending at Stop, which cuts it. The model gave its account before
 * that, or gives it only at the response's end. The providers then send what they still send for
 * the reply: a response the Run did not cancel gives its account, if not yet given, and its end,
 * and the output driver settles its synthesis once done with it. A closing then settles the last
 * answer, lets the reply be delivered and speaks its farewell, which plays; Ending's operations
 * are answered. Returns what the model was told at the end, the result's end, and the usage's
 * completeness.
 */
function endDuringReply(cause: Cause, accountAt: AccountAt) {
  const sim = onCascade(goodbyeDesign, sample("goodbye-interview-input/v1"));
  goLive(sim);
  feed(
    sim,
    spokenOutput(
      "out-1",
      { inputTokens: 120, outputTokens: 30 },
      { characters: 12, audioMs: 1_500 },
    ),
    recorded.listening("listening-1"),
    recorded.participantSpeech(["<answer>"]),
    recorded.listeningUsage("listening-1", 2_300),
    [{ driver: "speech_input", type: "turn_ended" }],
    recorded.modelReply("out-2", ["<words>"]).slice(0, 1),
    accountAt === "before the cut" ? recorded.modelUsage("out-2", 210, 25) : [],
  );

  const modelCommands = () =>
    sim
      .commands()
      .filter((command) => command.driver === "model")
      .map(label);

  const asked = modelCommands().length;
  const beforeCut = sim.commands().length;

  switch (cause) {
    case "finish_interview":
      feed(
        sim,
        recorded
          .modelReply("out-2", [], [{ callId: "call-1", name: "finish_interview" }])
          .slice(0, 1),
      );
      break;
    case "the time limit":
      sim.advance((timerAt(sim.stored().lifecycle, "TimeLimit") ?? sim.now()) - sim.now());
      break;
    case "Stop":
      sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
      break;
  }

  const atCut = modelCommands().slice(asked);
  const cancelled = atCut.includes("model cancel out-2");
  // A cut output's driver settles its synthesis once it cancelled it; one the closing lets
  // finish gives its account, if not yet given, and its end, and its synthesis settles after.
  feed(
    sim,
    cancelled
      ? recorded.outputUsage("out-2", 7, 400)
      : [
          ...(accountAt === "at the response's end" ? recorded.modelUsage("out-2", 210, 25) : []),
          ...recorded.modelReply("out-2", []),
          ...recorded.outputUsage("out-2", 7, 400),
        ],
  );

  if (sim.stored().lifecycle.phase === "closing") {
    // The closing settles the last answer, already committed, lets the reply be delivered to
    // its end, then its farewell plays; the closing ends once it played and the margin passed.
    const [started, stopped] = recorded.delivered("run:closing", sim.now() + 1_500);
    feed(
      sim,
      recorded.finalized(),
      recorded.delivered("out-2", sim.now() + 500),
      started === undefined ? [] : [started],
      recorded.outputUsage("run:closing", 19, 1_000),
      stopped === undefined ? [] : [stopped],
    );
    const closingEndsAt = sim.commands().length;
    sim.advance(4_000);
    answerEnding(sim, closingEndsAt);
  } else answerEnding(sim, beforeCut);

  return {
    atCut,
    result: sim.deliveries().map(summary),
    usage: sealUsage(sim.stored().record.usage).completeness,
  };
}

test("D29 · D5 · Cascade · a reply the closing lets finish leaves the usage complete, for either account; one Stop cuts leaves it complete or incomplete exactly as package 7's, for the same accounts", () => {
  const causes = ["finish_interview", "the time limit", "Stop"] as const;
  const accounts = ["before the cut", "at the response's end"] as const;

  const outcomes = causes.flatMap((cause) =>
    accounts.map((accountAt) => ({ cause, accountAt, ...endDuringReply(cause, accountAt) })),
  );

  // No closing cuts the reply (D5, #1227): its response runs to its end, so its account is in
  // and the usage complete, whether it closed by its own finish_interview call or by the time
  // limit. Stop cancels the response it cuts, as package 7's, measured on its real Runtime host
  // with its Cascade stand-ins: the usage is complete when the model had given its account, and
  // incomplete when it had not. No end carries a warning.
  const ended = {
    finish_interview: { outcome: "ended", endReason: "agent_requested_end", warnings: [] },
    "the time limit": { outcome: "ended", endReason: "timebox_reached", warnings: [] },
    Stop: { outcome: "ended", endReason: "participant_stopped", warnings: [] },
  } as const;

  assert.deepEqual(
    outcomes,
    causes.flatMap((cause) =>
      accounts.map((accountAt) => ({
        cause,
        accountAt,
        atCut: cause === "Stop" ? ["model cancel out-2"] : [],
        result: [ended[cause]],
        usage: cause !== "Stop" || accountAt === "before the cut" ? "complete" : "incomplete",
      })),
    ),
  );
});
