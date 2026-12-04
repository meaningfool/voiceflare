/**
 * The transcript completeness and its reasons in the terminal result Lab and Product receive
 * (`src/browser/runtimeTerminalResult.ts`), compared with package 7's for each case, on Realtime.
 * Each Run is driven through the pure pass runner with the drivers' messages; its
 * result is built as the host builds it, from the Lifecycle and the Record (`terminalResult`).
 *
 * Package 7's values were measured at fd2b58f5 on package 7's Runtime, through its controller
 * with a controlled side connection answering as OpenAI does. They are kept here as fixed values.
 * Realtime names a participant item by OpenAI's item id, which the core's commit carries too.
 */
import assert from "node:assert/strict";
import { Match } from "effect";
import { test } from "vitest";
import type { ResultWarning } from "../../shared/contracts/resultWarnings.ts";
import type { TranscriptIncompleteReason } from "../../shared/contracts/runtimeTerminalResult.ts";
import { goodbyeDesign } from "../designs/goodbye/design.ts";
import { originalDesign } from "../designs/original/design.ts";
import { questionsDesign } from "../designs/questions/design.ts";
import { timerAt } from "../lifecycle/lifecycle.ts";
import { sample } from "../designs/api/inputSamples.testing.ts";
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

  if (result === null || result.outcome === "failed_to_start")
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

const unresolved: TranscriptIncompleteReason = { kind: "final_input_unresolved" };
const gap: TranscriptIncompleteReason = { kind: "conversation_evidence_gap" };

type RealtimeRun = Readonly<{ sim: RealtimeSimulation; openai: OpenAiFake }>;

/** An Original Run on Realtime whose opening was spoken and played. */
function realtimeOpened(design: "original" | "goodbye" = "original"): RealtimeRun {
  const sim =
    design === "original"
      ? onRealtime(originalDesign, sample("original-interview-input/v1"))
      : onRealtime(goodbyeDesign, sample("goodbye-interview-input/v1"));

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
  package7: Completeness;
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
    package7: complete,
  },
  {
    name: "Stop while an answer committed before awaits its transcript, which never arrives",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      stop(run.sim);
    },
    package7: incomplete(pending("item-1")),
  },
  {
    name: "Stop while speech is buffered: its commit's transcript never arrives",
    run: (run) => {
      run.openai.startSpeaking(null);
      stop(run.sim);
    },
    package7: incomplete(pending("item-1")),
  },
  {
    name: "Stop while speech is buffered: its commit is transcribed",
    run: (run) => {
      run.openai.startSpeaking("<last words>");
      stop(run.sim);
    },
    package7: complete,
  },
  {
    name: "an answer transcribed with no words",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(), "   ");
      stop(run.sim);
    },
    package7: incomplete(failed("item-1")),
  },
  {
    name: "an answer whose transcription failed",
    run: (run) => {
      const itemId = run.openai.startSpeaking();
      run.openai.endTurn(itemId, null);
      feed(run.sim, recorded.transcriptionFailed(itemId));
      stop(run.sim);
    },
    package7: incomplete(failed("item-1")),
  },
  {
    name: "Stop while speech is buffered: OpenAI refuses its commit",
    run: (run) => {
      run.openai.startSpeaking("<last words>");
      run.openai.refuseCommit("another_provider_error");
      stop(run.sim);
    },
    package7: incomplete(unresolved),
  },
  {
    name: "Stop while an answer awaits its transcript and speech is buffered: OpenAI refuses the commit",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      run.openai.startSpeaking("<last words>");
      run.openai.refuseCommit("another_provider_error");
      stop(run.sim);
    },
    package7: incomplete(pending("item-1"), unresolved),
  },
  {
    name: "Stop while an answer awaits its transcript and speech is buffered: neither transcript arrives",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      run.openai.startSpeaking(null);
      stop(run.sim);
    },
    package7: incomplete(pending("item-1"), pending("item-2")),
  },
  { name: "a restart while live, nothing heard", run: restart, package7: complete },
  {
    name: "a restart while live, speech buffered",
    run: (run) => {
      run.openai.startSpeaking("<half an answer>");
      restart(run);
    },
    package7: incomplete(unresolved),
  },
  {
    name: "a restart while live, an answer awaiting its transcript",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      restart(run);
    },
    package7: incomplete(pending("item-1")),
  },
  {
    name: "a restart while live, after an answer was transcribed",
    run: (run) => {
      run.openai.turn("<answer>");
      restart(run);
    },
    package7: complete,
  },
  { name: "the side connection lost while live, nothing heard", run: sideLost, package7: complete },
  {
    name: "the side connection lost while live, speech buffered",
    run: (run) => {
      run.openai.startSpeaking("<half an answer>");
      sideLost(run);
    },
    package7: incomplete(unresolved),
  },
  {
    name: "the side connection lost while live, an answer awaiting its transcript",
    run: (run) => {
      run.openai.endTurn(run.openai.startSpeaking(null), null);
      sideLost(run);
    },
    package7: incomplete(pending("item-1")),
  },
];

test("D12 · D22 · Realtime · the result's transcript completeness and its reasons are package 7's, under the same names, for each case", () => {
  const measured = realtimeCases.map(({ name, run }) => {
    const opened = realtimeOpened();
    run(opened);

    return { name, result: realtimeEnds(opened) };
  });

  assert.deepEqual(
    measured,
    realtimeCases.map(({ name, package7 }) => ({ name, result: package7 })),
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
 * the answer before, as at the end of Original's closing, where turn detection is off, or at Stop,
 * the item holds no answer: the call is hung up at once and the transcript is complete. Speech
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
      openai.call(reply, "finish_interview");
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

    assert.equal(sim.stored().lifecycle.phase, "ending");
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

  assert.deepEqual(measured, [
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

test("D12 · D21 · Realtime · a restart during Goodbye's closing leaves the transcript incomplete with an evidence gap, as package 7's, whatever began the closing", () => {
  const measured = (["finish_interview", "the time limit"] as const).map((cause) => {
    const opened = realtimeOpened("goodbye");
    const { sim, openai } = opened;

    if (cause === "finish_interview") {
      openai.turn("<answer>");
      openai.settle();
      openai.call(openai.latest(), "finish_interview");
      openai.settle();
    } else sim.advance((timerAt(sim.stored().lifecycle, "TimeLimit") ?? sim.now()) - sim.now());
    assert.equal(sim.stored().lifecycle.phase, "closing");
    restart(opened);

    return realtimeEnds(opened);
  });

  assert.deepEqual(measured, [incomplete(gap), incomplete(gap)]);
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
 * An interviewer reply that OpenAI ends as cancelled or failed on its own while live, after it
 * streamed words (#1150). Package 7, measured at 87e5b04c through its durable Realtime host with
 * a controlled side connection: the interview ends as interrupted with `runtime_failed` and no
 * warning, whatever the status, and the transcript is complete. Package 7 keeps the reply's words
 * when OpenAI sent the reply's final transcript before its end. Without one it loses them, because
 * it reads no streamed text. The new runtime keeps the streamed words in that case too, as it keeps
 * a cut reply's (X3), so the complete transcript holds what was said.
 */
test("D12 · D22 · X3 · Realtime · a reply OpenAI cancels or fails on its own while live ends the Run as package 7's and keeps the words it produced", () => {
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
  assert.deepEqual(measured, [
    {
      status: "cancelled",
      finalTranscript: true,
      end: runtimeFailed,
      completeness: complete,
      turns: kept,
    },
    // Package 7: ["<question>", "<answer>"], the streamed words lost.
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
    // Package 7: ["<question>", "<answer>"], the streamed words lost.
    {
      status: "failed",
      finalTranscript: false,
      end: runtimeFailed,
      completeness: complete,
      turns: kept,
    },
  ]);
});

/** The interview's end as Product receives it: its outcome, end reason and warnings. */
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

  if (result === null || result.outcome === "failed_to_start")
    throw new Error("the Run did not end live");

  return [
    result.outcome,
    "reason" in result ? result.reason : record.result?.endReason,
    record.result?.warnings,
  ];
}

type ClosingFailure = Readonly<{
  design: "goodbye" | "questions" | "original";
  status: "cancelled" | "failed";
  end: readonly unknown[];
  completeness: Completeness;
  turns: readonly string[];
}>;

/**
 * The participant answers, the interviewer's reply calls `finish_interview` and the closing
 * begins: Goodbye and Questions speak their sentence in a reply of its own, Original lets the
 * reply that called it finish. OpenAI then ends that closing reply on its own as `status`, with
 * its final transcript, after its audio began or, with `audio` false, before.
 */
function closingReplyEnds(
  design: ClosingFailure["design"],
  status: ClosingFailure["status"],
  audio = true,
): ClosingFailure {
  const sim = Match.value(design).pipe(
    Match.when("goodbye", () => onRealtime(goodbyeDesign, sample("goodbye-interview-input/v1"))),
    Match.when("questions", () =>
      onRealtime(questionsDesign, sample("questions-interview-input/v1")),
    ),
    Match.orElse(() => onRealtime(originalDesign, sample("original-interview-input/v1"))),
  );

  const openai = fakeOpenAi(sim);
  goLive(sim);
  openai.settle();
  openai.reply(openai.latest(), ["<question>"]);
  openai.turn("<answer>");
  openai.settle();
  const answered = openai.latest();
  const words = design === "original" ? ["<last ", "words>"] : ["<closing ", "sentence>"];

  if (design === "original" && audio) openai.speak(answered, words);
  openai.call(answered, "finish_interview");

  // The reply that called finish_interview ends with no words; the closing waits for it (D5).
  if (design !== "original") openai.finish(answered);
  openai.settle();
  assert.equal(sim.stored().lifecycle.phase, "closing");
  const closing = design === "original" ? answered : openai.latest();

  if (design !== "original" && audio) openai.speak(closing, words);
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
 * A closing reply OpenAI cancels or fails on its own (#1150, #1154). Package 7, measured at
 * 87e5b04c through its durable Realtime host with a controlled side connection, whatever the
 * status: the interview is interrupted and the reason stays `agent_requested_end`. Goodbye's and
 * Questions' closing reply warns `closing_response_failed`, then `post_end_output_leaked` when its
 * audio had begun: package 7 observes that closing inside its own Ending and counts its audio
 * there as leaked. Original's finishing reply warns `agent_output_not_fully_delivered` alone. The
 * transcript keeps the reply's words. Package 7 also reports Original's transcript incomplete with
 * an evidence gap, where the new runtime reports it complete with the words kept.
 */
test("D12 · D22 · X3 · Realtime · a closing reply OpenAI cancels or fails on its own interrupts the interview, keeps the reason and its words, and warns as package 7's, on Goodbye's and Questions' closings and on Original's finishing", () => {
  const measured = (["goodbye", "questions", "original"] as const).flatMap((design) =>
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

  assert.deepEqual(measured, [
    { design: "goodbye", status: "cancelled", ...farewellFailed },
    { design: "goodbye", status: "failed", ...farewellFailed },
    { design: "questions", status: "cancelled", ...farewellFailed },
    { design: "questions", status: "failed", ...farewellFailed },
    { design: "original", status: "cancelled", ...finishingFailed },
    { design: "original", status: "failed", ...finishingFailed },
  ]);

  // Package 7: before the closing reply's audio began, nothing leaked.
  assert.deepEqual(
    (["cancelled", "failed"] as const).map(
      (status) => closingReplyEnds("goodbye", status, false).end,
    ),
    [
      ["interrupted", "agent_requested_end", ["closing_response_failed"]],
      ["interrupted", "agent_requested_end", ["closing_response_failed"]],
    ],
  );
});

/**
 * Where package 7 marks the transcript incomplete and the new runtime, by the decision on #1148,
 * keeps the words and marks it complete: a Realtime reply cut before its final transcript (package
 * 7: `conversation_evidence_gap` and the reply's item pending).
 */
test("D12 · D22 · X3 · the words package 7 leaves pending in these cases are kept, and the transcript is complete", () => {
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
      // The interviewer turns' cut flags: the reply the end cut is delivered as cut (#1273).
      cut: turns.flatMap((turn) => ("cut" in turn ? [turn.cut] : [])),
    };
  });

  assert.deepEqual(realtime, [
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
 * A restart while the interviewer's reply is in progress (decided on #1148): words the reply had
 * produced and whose text lived only in the lost execution's memory are lost, so the transcript is
 * incomplete with `conversation_evidence_gap`. A reply cut before the restart keeps its words and
 * leaves no gap.
 *
 * Package 7, for comparison, gives the gap and the reply's item pending, measured on this pull
 * request at fd2b58f5; the new runtime does not read OpenAI's item ids (drop 11).
 */
test("D12 · D14 · D22 · a restart while the interviewer's reply is in progress loses the words the Record does not have and leaves an evidence gap; a reply cut before it keeps them", () => {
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

  assert.deepEqual(realtime, [
    { reply: "in progress", result: incomplete(gap), turns: ["<question>", "<answer>"] },
    {
      reply: "cut by Stop first",
      result: complete,
      turns: ["<question>", "<answer>", "<half a reply>"],
    },
  ]);
});

type RestartCase = Readonly<{
  name: string;
  warnings(): readonly ResultWarning[] | undefined;
  /** Package 7's warnings for the case, in its order, measured at 87e5b04c. */
  package7: readonly ResultWarning[];
  /** The warnings package 7 gives that the new runtime does not, and those it adds. */
  differences: Readonly<{ missing: readonly ResultWarning[]; added: readonly ResultWarning[] }>;
}>;

const same = { missing: [], added: [] } as const;

/**
 * The Realtime Run restarts, or loses its side connection, as the case says, then ends; its
 * result's warnings.
 */
function realtimeRestartWarnings(
  before: (run: RealtimeRun) => void,
  design?: "goodbye",
  lose: (run: RealtimeRun) => void = restart,
) {
  return () => {
    const opened = realtimeOpened(design);
    before(opened);
    lose(opened);
    realtimeEnds(opened);

    return opened.sim.stored().record.result?.warnings;
  };
}

/**
 * Package 7 adds each warning as it arises (`addWarning`). After a Realtime restart while live,
 * with its alarms firing when they are due, its release starts at the drain checkpoint, nine
 * seconds after Ending starts, and reports what the side connection may have missed; at the
 * cutoff it gives up the final input that no session settled, and the session's close was never
 * confirmed. A restart during the closing gives the closing's warning first, then the release's.
 * It was measured through package 7's controller with a controlled side connection, firing each
 * alarm when it was due (a probe that fires them a second late skips the drain checkpoint and
 * reverses the two warnings). A side connection lost while live gives the same warnings as a
 * restart while live (decided on #1153).
 *
 * The differences, decided on #1153: the new runtime takes the hang-up's answer as the session's
 * close, so it gives no `session_close_unconfirmed`, and with an answer awaiting its transcript
 * it reports the session closed with that answer pending.
 */
const realtimeLosses = [
  ["a restart while live", restart],
  ["the side connection lost while live", sideLost],
] as const;

const realtimeLiveCases = [
  ["nothing heard", () => undefined],
  ["speech buffered", (run) => void run.openai.startSpeaking("<half an answer>")],
  ["after an answer was transcribed", (run) => void run.openai.turn("<answer>")],
  [
    "an answer awaiting its transcript",
    (run) => run.openai.endTurn(run.openai.startSpeaking(null), null),
  ],
] as const satisfies readonly (readonly [string, (run: RealtimeRun) => void])[];

const restartCases: readonly RestartCase[] = [
  ...realtimeLosses.flatMap(([loss, lose]) =>
    realtimeLiveCases.flatMap(([name, before]): RestartCase[] =>
      loss === "a restart while live" || name !== "after an answer was transcribed"
        ? [
            {
              name: `Realtime · ${loss}, ${name}`,
              warnings: realtimeRestartWarnings(before, undefined, lose),
              package7: [
                "provider_observation_gap",
                "final_input_may_be_incomplete",
                "session_close_unconfirmed",
              ],
              differences: {
                missing: ["session_close_unconfirmed"],
                added:
                  name === "an answer awaiting its transcript"
                    ? ["session_closed_with_pending_input"]
                    : [],
              },
            },
          ]
        : [],
    ),
  ),
  {
    name: "Realtime · a restart during Goodbye's closing, after finish_interview",
    warnings: realtimeRestartWarnings(({ openai }) => {
      openai.turn("<answer>");
      openai.settle();
      openai.call(openai.latest(), "finish_interview");
      openai.settle();
    }, "goodbye"),
    package7: ["closing_recovery_uncertain", "provider_observation_gap"],
    differences: same,
  },
];

test("D22 · D14 · R12 · after a restart, or a Realtime side connection lost while live, the warnings package 7 also gives come in package 7's order, the order in which they arose, and the differences are the ones listed", () => {
  const measured = restartCases.map(({ name, warnings, package7 }) => {
    const given = warnings() ?? [];

    return {
      name,
      order: given.filter((warning) => package7.includes(warning)),
      differences: {
        missing: package7.filter((warning) => !given.includes(warning)),
        added: given.filter((warning) => !package7.includes(warning)),
      },
    };
  });

  assert.deepEqual(
    measured,
    restartCases.map(({ name, package7, differences }) => ({
      name,
      order: package7.filter((warning) => !differences.missing.includes(warning)),
      differences,
    })),
  );
});
