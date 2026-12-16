/**
 * The transcript completeness and its reasons, and the warnings, in the terminal result Lab
 * receives (`src/browser/runtimeTerminalResult.ts`), for each way a Realtime Run ends. Each Run
 * is driven through the pure pass runner with the drivers' messages; its result is built as the
 * host builds it, from the Lifecycle and the Record (`terminalResult`). Realtime names a
 * participant item by OpenAI's item id, which the core's commit carries too.
 */
import { expect, test } from "vitest";
import type { TranscriptIncompleteReason } from "../../shared/contracts/runtimeTerminalResult.ts";
import { providerLedDesign } from "../designs/providerLed/design.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import { withFarewell, withoutFarewell } from "../designs/api/inputSamples.testing.ts";
import type { Stored } from "../run/pass.ts";
import {
  fakeOpenAi,
  feed,
  goLive,
  onRealtime,
  recorded,
  type OpenAiFake,
  type RealtimeSimulation,
} from "../run/realtime.testing.ts";
import { terminalResult, transcriptTurns } from "./result.ts";

type Completeness = Readonly<{
  completeness: "complete" | "incomplete";
  reasons: readonly TranscriptIncompleteReason[];
}>;

/** The completeness the host's terminal result carries for the Run as it ended. */
function completenessOf(sim: Readonly<{ stored(): Stored }>): Completeness {
  const { lifecycle, record } = sim.stored();

  const result = terminalResult(
    "run",
    lifecycle,
    record,
    {
      revision: 0,
      digest: `sha256:${"0".repeat(64)}`,
      turnCount: 0,
    },
    null,
  );

  if (result === null || result.outcome === "failed_to_start" || result.outcome === "lost")
    throw new Error("the Run did not end live");

  return {
    completeness: result.transcriptCompleteness,
    reasons: result.transcriptIncompleteReasons,
  };
}

const complete: Completeness = { completeness: "complete", reasons: [] };

function incomplete(...reasons: readonly TranscriptIncompleteReason[]): Completeness {
  return { completeness: "incomplete", reasons };
}

const pending = (itemId: string): TranscriptIncompleteReason => ({
  kind: "eligible_transcript_item_pending",
  itemId,
  role: "participant",
});

const failed = (itemId: string): TranscriptIncompleteReason => ({
  kind: "eligible_transcript_item_failed",
  itemId,
  role: "participant",
});

const unresolved: TranscriptIncompleteReason = {
  kind: "final_input_unresolved",
};
const gap: TranscriptIncompleteReason = { kind: "conversation_evidence_gap" };

type RealtimeRun = Readonly<{ sim: RealtimeSimulation; openai: OpenAiFake }>;

/** A Run without a farewell on Realtime whose opening was spoken and played. */
function realtimeOpened(
  design: "without farewell" | "with farewell" = "without farewell",
): RealtimeRun {
  const sim =
    design === "without farewell"
      ? onRealtime(providerLedDesign, withoutFarewell)
      : onRealtime(providerLedDesign, withFarewell);

  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question>"]);

  return { sim, openai };
}

/** OpenAI answers what Ending sends, through its drain checkpoint and its cutoff. */
function realtimeEnds({ sim, openai }: RealtimeRun): Completeness {
  for (const step of [0, 9_000, 1_000]) {
    sim.advance(step);
    openai.settle();
  }

  return completenessOf(sim);
}

function stop(sim: RealtimeSimulation): void {
  sim.send({ source: "browser", kind: "stop", cause: "participant_stopped" });
}

/** The Runtime restarts: the side connection is gone with it. */
function restart({ sim, openai }: RealtimeRun): void {
  openai.loseSide();
  sim.restart();
}

/** The side connection closes while live: the Run fails, and OpenAI can no longer be reached. */
function sideLost({ sim, openai }: RealtimeRun): void {
  feed(sim, recorded.sideLost());
  openai.loseSide();
}

type Case<Run> = Readonly<{
  name: string;
  run(run: Run): void;
  expected: Completeness;
}>;

/**
 * Each case's participant activity, by the items OpenAI gives them: `item-1` is the first speech,
 * `item-2` the next.
 */
const realtimeCases: readonly Case<RealtimeRun>[] = [
  {
    name: "Stop after an answer was transcribed",
    run: (run) => {
      run.openai.turn("<answer>");
      stop(run.sim);
    },
    expected: complete,
  },
  {
    name: "Stop while an answer committed before awaits its transcript, which never arrives",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      stop(run.sim);
    },
    expected: incomplete(pending("item-1")),
  },
  {
    name: "Stop while speech is buffered: its commit's transcript never arrives",
    run: (run) => {
      run.openai.startSpeaking(null);
      stop(run.sim);
    },
    expected: incomplete(pending("item-1")),
  },
  {
    name: "Stop while speech is buffered: its commit is transcribed",
    run: (run) => {
      run.openai.startSpeaking("<last words>");
      stop(run.sim);
    },
    expected: complete,
  },
  {
    name: "an answer transcribed with no words",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(), "   ");
      stop(run.sim);
    },
    expected: incomplete(failed("item-1")),
  },
  {
    name: "an answer whose transcription failed",
    run: (run) => {
      const itemId = run.openai.startSpeaking();
      run.openai.endTurn(itemId, null);
      feed(run.sim, recorded.transcriptionFailed(itemId));
      stop(run.sim);
    },
    expected: incomplete(failed("item-1")),
  },
  {
    name: "Stop while speech is buffered: OpenAI refuses its commit",
    run: (run) => {
      run.openai.startSpeaking("<last words>");
      run.openai.refuseCommit("another_provider_error");
      stop(run.sim);
    },
    expected: incomplete(unresolved),
  },
  {
    name: "Stop while an answer awaits its transcript and speech is buffered: OpenAI refuses the commit",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      run.openai.startSpeaking("<last words>");
      run.openai.refuseCommit("another_provider_error");
      stop(run.sim);
    },
    expected: incomplete(pending("item-1"), unresolved),
  },
  {
    name: "Stop while an answer awaits its transcript and speech is buffered: neither transcript arrives",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      run.openai.startSpeaking(null);
      stop(run.sim);
    },
    expected: incomplete(pending("item-1"), pending("item-2")),
  },
  {
    name: "a restart while live, nothing heard",
    run: restart,
    expected: complete,
  },
  {
    name: "a restart while live, speech buffered",
    run: (run) => {
      run.openai.startSpeaking("<half an answer>");
      restart(run);
    },
    expected: incomplete(unresolved),
  },
  {
    name: "a restart while live, an answer awaiting its transcript",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      restart(run);
    },
    expected: incomplete(pending("item-1")),
  },
  {
    name: "a restart while live, after an answer was transcribed",
    run: (run) => {
      run.openai.turn("<answer>");
      restart(run);
    },
    expected: complete,
  },
  {
    name: "the side connection lost while live, nothing heard",
    run: sideLost,
    expected: complete,
  },
  {
    name: "the side connection lost while live, speech buffered",
    run: (run) => {
      run.openai.startSpeaking("<half an answer>");
      sideLost(run);
    },
    expected: incomplete(unresolved),
  },
  {
    name: "the side connection lost while live, an answer awaiting its transcript",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      sideLost(run);
    },
    expected: incomplete(pending("item-1")),
  },
];

test("D12 · D22 · Realtime · the result's transcript completeness and its reasons, for each way the Run ends", () => {
  const measured = realtimeCases.map(({ name, run }) => {
    const opened = realtimeOpened();
    run(opened);

    return { name, result: realtimeEnds(opened) };
  });

  expect(measured).toStrictEqual(
    realtimeCases.map(({ name, expected }) => ({ name, result: expected })),
  );
});

type EndingCommit = Readonly<{
  /** The phase right after OpenAI answered Ending's first commands, before any wait ran. */
  phase: string;
  end: readonly unknown[];
  completeness: Completeness;
  participant: readonly string[];
}>;

/**
 * Ending commits the input buffer, and OpenAI makes an item from it whose transcript never
 * arrives (#1244, the eval `original-B` on 5b542219). With no participant speech started since
 * the answer before, as at the end of a closing without farewell, where turn detection is off,
 * or at Stop, the item holds no answer: the call is hung up at once and the transcript is complete. Speech
 * that started before Stop is an answer still being transcribed at the end, as before #1244: the
 * call waits for its words until the 9 s checkpoint, and the transcript is incomplete without
 * them.
 */
test("D19 · D22 · Realtime · an item that Ending's commit makes with no participant speech since the answer before never leaves the transcript incomplete; an answer still being transcribed at the end is awaited, then pending", () => {
  const cases = ["the closing's end", "Stop", "Stop while speaking"] as const;

  const measured = cases.map((cause): EndingCommit => {
    const opened = realtimeOpened();
    const { sim, openai } = opened;
    openai.turn("<answer>");
    openai.settle();

    if (cause === "the closing's end") {
      const reply = openai.latest();
      openai.speak(reply, ["<last words>"]);
      openai.call(reply, "finish");
      openai.settle();
      openai.finish(reply);
      openai.play(reply);
      openai.bufferWithoutSpeech();
      sim.advance(2_000);
    } else {
      if (cause === "Stop while speaking") openai.startSpeaking(null);
      else openai.bufferWithoutSpeech();
      stop(sim);
    }

    expect(sim.stored().lifecycle.phase).toBe("ending");
    openai.settle();
    const { phase } = sim.stored().lifecycle;
    const completeness = realtimeEnds(opened);

    return {
      phase,
      end: productEnd(sim),
      completeness,
      participant: sim
        .stored()
        .record.transcript.flatMap((entry) => (entry.role === "participant" ? [entry.text] : [])),
    };
  });

  expect(measured).toStrictEqual([
    {
      phase: "ended",
      end: ["completed", "agent_requested_end", []],
      completeness: complete,
      participant: ["<answer>"],
    },
    {
      phase: "ended",
      end: ["completed", "participant_stopped", []],
      completeness: complete,
      participant: ["<answer>"],
    },
    {
      phase: "ending",
      end: [
        "completed",
        "participant_stopped",
        ["final_input_may_be_incomplete", "session_closed_with_pending_input"],
      ],
      completeness: incomplete(pending("item-2")),
      participant: ["<answer>", ""],
    },
  ]);
});

test("D12 · D21 · Realtime · a restart during a farewell closing leaves the transcript incomplete with an evidence gap, whatever began the closing", () => {
  const measured = (["finish", "the time limit"] as const).map((cause) => {
    const opened = realtimeOpened("with farewell");
    const { sim, openai } = opened;

    if (cause === "finish") {
      openai.turn("<answer>");
      openai.settle();
      openai.call(openai.latest(), "finish");
      openai.settle();
    } else sim.advance((timerAt(sim.stored().lifecycle, "TimeLimit") ?? sim.now()) - sim.now());
    expect(sim.stored().lifecycle.phase).toBe("closing");
    restart(opened);

    return {
      completeness: realtimeEnds(opened),
      warnings: sim.stored().record.result?.warnings,
    };
  });

  expect(measured).toStrictEqual([
    {
      completeness: incomplete(gap),
      warnings: ["closing_recovery_uncertain", "provider_observation_gap"],
    },
    {
      completeness: incomplete(gap),
      warnings: ["closing_recovery_uncertain", "provider_observation_gap"],
    },
  ]);
});

type EndedReply = Readonly<{
  status: "cancelled" | "failed";
  finalTranscript: boolean;
  /** The delivered result's outcome, end reason and warnings. */
  end: readonly unknown[];
  completeness: Completeness;
  turns: readonly string[];
}>;

/**
 * OpenAI ends the reply on its own as `status`, after it streamed `words`, with its final
 * transcript before its end or without one; its audio then stops playing.
 */
function openAiEnds(
  run: RealtimeRun,
  reply: string,
  words: readonly string[],
  status: EndedReply["status"],
  finalTranscript: boolean,
): EndedReply {
  const { sim, openai } = run;
  openai.speak(reply, words);
  feed(sim, recorded.responseDone(reply, finalTranscript ? words.join("") : null, status));
  openai.settle();
  openai.play(reply);
  const completeness = realtimeEnds(run);
  const { record } = sim.stored();

  return {
    status,
    finalTranscript,
    end: [record.result?.outcome, record.result?.endReason, record.result?.warnings],
    completeness,
    turns: transcriptTurns(record).map(({ text }) => text),
  };
}

/**
 * An agent reply that OpenAI ends as cancelled or failed on its own while live, after it
 * streamed words (#1150): the Run fails with `runtime_failed` and no warning, whatever the
 * status, and the transcript is complete. The reply's words are kept whether or not OpenAI sent
 * its final transcript before its end: without one, the streamed words are kept, as a cut
 * reply's are (X3).
 */
test("D12 · D22 · X3 · Realtime · a reply OpenAI cancels or fails on its own while live fails the Run and keeps the words it produced", () => {
  const measured = (["cancelled", "failed"] as const).flatMap((status) =>
    ([true, false] as const).map((finalTranscript) => {
      const opened = realtimeOpened();
      opened.openai.turn("<answer>");
      opened.openai.settle();

      return openAiEnds(
        opened,
        opened.openai.latest(),
        ["<half a ", "reply>"],
        status,
        finalTranscript,
      );
    }),
  );

  const runtimeFailed = ["failed", "runtime_failed", []];
  const kept = ["<question>", "<answer>", "<half a reply>"];
  expect(measured).toStrictEqual([
    {
      status: "cancelled",
      finalTranscript: true,
      end: runtimeFailed,
      completeness: complete,
      turns: kept,
    },
    {
      status: "cancelled",
      finalTranscript: false,
      end: runtimeFailed,
      completeness: complete,
      turns: kept,
    },
    {
      status: "failed",
      finalTranscript: true,
      end: runtimeFailed,
      completeness: complete,
      turns: kept,
    },
    {
      status: "failed",
      finalTranscript: false,
      end: runtimeFailed,
      completeness: complete,
      turns: kept,
    },
  ]);
});

/** The Run's end as Lab receives it: its outcome, end reason and warnings. */
function productEnd(sim: Readonly<{ stored(): Stored }>): readonly unknown[] {
  const { lifecycle, record } = sim.stored();

  const result = terminalResult(
    "run",
    lifecycle,
    record,
    {
      revision: 0,
      digest: `sha256:${"0".repeat(64)}`,
      turnCount: 0,
    },
    null,
  );

  if (result === null || result.outcome === "failed_to_start" || result.outcome === "lost")
    throw new Error("the Run did not end live");

  return [
    result.outcome,
    "reason" in result ? result.reason : record.result?.endReason,
    record.result?.warnings,
  ];
}

type ClosingFailure = Readonly<{
  design: "with farewell" | "without farewell";
  status: "cancelled" | "failed";
  end: readonly unknown[];
  completeness: Completeness;
  turns: readonly string[];
}>;

/**
 * The participant answers, the agent's reply calls `finish` and the closing
 * begins: a farewell is spoken in a reply of its own; without one, the closing lets the
 * reply that called it finish. OpenAI then ends that closing reply on its own as `status`, with
 * its final transcript, after its audio began or, with `audio` false, before.
 */
function closingReplyEnds(
  design: ClosingFailure["design"],
  status: ClosingFailure["status"],
  audio = true,
): ClosingFailure {
  const sim =
    design === "with farewell"
      ? onRealtime(providerLedDesign, withFarewell)
      : onRealtime(providerLedDesign, withoutFarewell);

  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question>"]);
  openai.turn("<answer>");
  openai.settle();
  const answered = openai.latest();
  const words = design === "without farewell" ? ["<last ", "words>"] : ["<closing ", "sentence>"];

  if (design === "without farewell" && audio) openai.speak(answered, words);
  openai.call(answered, "finish");

  // The reply that called finish ends with no words; the closing waits for it (D5).
  if (design !== "without farewell") openai.finish(answered);
  openai.settle();
  expect(sim.stored().lifecycle.phase).toBe("closing");
  const closing = design === "without farewell" ? answered : openai.latest();

  if (design !== "without farewell" && audio) openai.speak(closing, words);
  feed(sim, recorded.responseDone(closing, words.join(""), status));
  openai.settle();

  if (audio) openai.play(closing);
  const completeness = realtimeEnds({ sim, openai });

  return {
    design,
    status,
    end: productEnd(sim),
    completeness,
    turns: transcriptTurns(sim.stored().record).map(({ text }) => text),
  };
}

/**
 * A closing reply OpenAI cancels or fails on its own (#1150, #1154), whatever the status: the
 * conversation is interrupted and the reason stays `agent_requested_end`. A farewell's closing
 * reply warns `closing_response_failed`, then `post_end_output_leaked` when its audio had begun. A
 * finishing reply without farewell warns `agent_output_not_fully_delivered` alone. The transcript
 * keeps the reply's words and is complete.
 */
test("D12 · D22 · X3 · Realtime · a closing reply OpenAI cancels or fails on its own interrupts the conversation, keeps the reason and its words, and warns, on a farewell closing and on a closing without farewell", () => {
  const measured = (["with farewell", "without farewell"] as const).flatMap((design) =>
    (["cancelled", "failed"] as const).map((status) => closingReplyEnds(design, status)),
  );

  const farewellFailed = {
    end: [
      "interrupted",
      "agent_requested_end",
      ["closing_response_failed", "post_end_output_leaked"],
    ],
    completeness: complete,
    turns: ["<question>", "<answer>", "<closing sentence>"],
  };

  const finishingFailed = {
    end: ["interrupted", "agent_requested_end", ["agent_output_not_fully_delivered"]],
    completeness: complete,
    turns: ["<question>", "<answer>", "<last words>"],
  };

  expect(measured).toStrictEqual([
    { design: "with farewell", status: "cancelled", ...farewellFailed },
    { design: "with farewell", status: "failed", ...farewellFailed },
    { design: "without farewell", status: "cancelled", ...finishingFailed },
    { design: "without farewell", status: "failed", ...finishingFailed },
  ]);

  // Before the closing reply's audio began, nothing leaked.
  expect(
    (["cancelled", "failed"] as const).map(
      (status) => closingReplyEnds("with farewell", status, false).end,
    ),
  ).toStrictEqual([
    ["interrupted", "agent_requested_end", ["closing_response_failed"]],
    ["interrupted", "agent_requested_end", ["closing_response_failed"]],
  ]);
});

/**
 * A Realtime reply cut before its final transcript, by Stop or by the side connection's loss,
 * keeps its streamed words and the transcript is complete (decided on #1148).
 */
test("D12 · D22 · X3 · a reply cut before its final transcript keeps its words, delivered cut, and the transcript is complete", () => {
  const realtime = (["Stop", "the side connection lost"] as const).map((end) => {
    const opened = realtimeOpened();
    const { sim, openai } = opened;
    openai.turn("<answer>");
    openai.settle();
    openai.speak(openai.latest(), ["<half a ", "reply>"]);

    if (end === "Stop") stop(sim);
    else sideLost(opened);

    const turns = transcriptTurns(sim.stored().record);

    return {
      end,
      result: realtimeEnds(opened),
      turns: turns.map(({ text }) => text),
      // The agent turns' cut flags: the reply the end cut is delivered as cut (#1273).
      cut: turns.flatMap((turn) => ("cut" in turn ? [turn.cut] : [])),
    };
  });

  expect(realtime).toStrictEqual([
    {
      end: "Stop",
      result: complete,
      turns: ["<question>", "<answer>", "<half a reply>"],
      cut: [false, true],
    },
    {
      end: "the side connection lost",
      result: complete,
      turns: ["<question>", "<answer>", "<half a reply>"],
      cut: [false, true],
    },
  ]);
});

/**
 * A restart while the agent's reply is in progress (decided on #1148): words the reply had
 * produced and whose text lived only in the lost execution's memory are lost, so the transcript is
 * incomplete with `conversation_evidence_gap`. A reply cut before the restart keeps its words and
 * leaves no gap.
 */
test("D12 · D14 · D22 · a restart while the agent's reply is in progress loses the words the Record does not have and leaves an evidence gap; a reply cut before it keeps them", () => {
  const realtime = (["in progress", "cut by Stop first"] as const).map((reply) => {
    const opened = realtimeOpened();
    const { sim, openai } = opened;
    openai.turn("<answer>");
    openai.settle();
    openai.speak(openai.latest(), ["<half a ", "reply>"]);

    if (reply === "cut by Stop first") stop(sim);
    restart(opened);

    return {
      reply,
      result: realtimeEnds(opened),
      turns: transcriptTurns(sim.stored().record).map(({ text }) => text),
    };
  });

  expect(realtime).toStrictEqual([
    {
      reply: "in progress",
      result: incomplete(gap),
      turns: ["<question>", "<answer>"],
    },
    {
      reply: "cut by Stop first",
      result: complete,
      turns: ["<question>", "<answer>", "<half a reply>"],
    },
  ]);
});
