import { describe, expect, it } from "vitest";
import {
  activityOf,
  judgeFinish,
  judgeInterruption,
  judgeLeakDiscarded,
  judgeOrderedStepsEarlyStop,
  judgeOrderedStepsProgression,
  judgeStop,
  judgeStopWhileSpeaking,
  judgeTimeLimit,
  pageErrorsCheck,
  type Check,
  type Decision,
  type ProviderEvent,
  type RuntimeCommand,
  type Settlement,
  type Turn,
  type UsageObservation,
} from "./checks.ts";

// The live suite's verdicts come from these judgments, which no keyless run reaches otherwise:
// a judgment that passes a broken Run would hide the regression the paid suite exists to catch.
// Each scenario's known-good Run passes, and each failure it is meant to catch fails it on the
// check that names that failure, alone.

const failures = (checks: readonly Check[]) =>
  checks.filter((check) => !check.ok).map((check) => check.finding);

const agent = (text: string, more: Partial<Turn> = {}): Turn => ({
  role: "agent",
  text,
  step: "conversation",
  cut: false,
  ignored: false,
  ...more,
});

const participant = (text: string, more: Partial<Turn> = {}): Turn => ({
  role: "participant",
  text,
  step: "conversation",
  cut: false,
  ignored: false,
  ...more,
});

const settlement = (
  reason: Settlement["labEndReason"],
  turns: readonly Turn[],
  more: Partial<Settlement> = {},
): Settlement => ({
  labOutcome: "ended",
  labEndReason: reason,
  result: {
    outcome: "completed",
    reason,
    transcriptCompleteness: "complete",
    incompleteReasons: [],
    liveAt: 1_000,
    endedAt: 90_000,
  },
  warnings: [],
  liveFailures: [],
  turns,
  ...more,
});

const answer = "The talks were clear and the room was quiet.";
const farewell = "That's all for today. Thank you, and goodbye.";

describe("a normal finish", () => {
  const question = agent("Welcome. What did you think of the talks?");

  it("passes a run with a farewell when it played in full after the answer", () => {
    const turns = [
      question,
      participant("The talks were clear and the room was quiet."),
      agent("That's all for today. Thank you and goodbye.", { step: "closing" }),
    ];

    expect(
      failures(
        judgeFinish({
          settled: settlement("agent_requested_end", turns),
          answer,
          farewell,
          announced: ["true"],
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "the farewell was cut",
      farewell,
      [agent(farewell, { step: "closing", cut: true })],
      [`agent cut at "${farewell}"`, `farewell cut at "${farewell}"`],
    ],
    [
      "a run with a farewell closed without it",
      farewell,
      [],
      [`no closing output says "${farewell}"; closing said nothing`],
    ],
    [
      "a run without a farewell played a closing output",
      null,
      [agent("That's all for today. Thank you, and goodbye.", { step: "closing" })],
      [
        `a farewell played though the run sets none: "That's all for today. Thank you, and goodbye."`,
      ],
    ],
  ] as const)("fails when %s", (_case, expected, closing, finding) => {
    const turns = [question, participant(answer), ...closing];
    const checks = judgeFinish({
      settled: settlement("agent_requested_end", turns),
      answer,
      farewell: expected,
      announced: expected === null ? [] : ["true"],
    });

    expect(failures(checks)).toEqual(finding);
  });

  it("fails, on that alone, when the page never announced the farewell", () => {
    const turns = [question, participant(answer), agent(farewell, { step: "closing" })];

    expect(
      failures(
        judgeFinish({
          settled: settlement("agent_requested_end", turns),
          answer,
          farewell,
          announced: ["false"],
        }),
      ),
    ).toEqual(["the page never announced the farewell"]);
  });

  it("fails, on that alone, when an agent turn before the closing was cut", () => {
    const turns = [question, participant(answer), agent("Thank you", { cut: true })];

    expect(
      failures(
        judgeFinish({
          settled: settlement("agent_requested_end", turns),
          answer,
          farewell: null,
          announced: [],
        }),
      ),
    ).toEqual([`agent cut at "Thank you"`]);
  });

  const result = settlement("agent_requested_end", []).result;

  it.each([
    [
      "a result warning",
      { warnings: ["agent_output_not_fully_delivered"] },
      "expected agent_requested_end, settled as Lab ended/agent_requested_end, result completed/agent_requested_end, transcript complete, warnings agent_output_not_fully_delivered",
    ],
    [
      "no word of Runtime's warnings",
      { warnings: null },
      "expected agent_requested_end, settled as Lab ended/agent_requested_end, result completed/agent_requested_end, transcript complete, warnings unknown",
    ],
    [
      "an incomplete transcript",
      {
        result: {
          outcome: "completed",
          reason: "agent_requested_end",
          transcriptCompleteness: "incomplete",
          incompleteReasons: ["final_input_unresolved"],
          liveAt: 1_000,
          endedAt: 90_000,
        },
      },
      "expected agent_requested_end, settled as Lab ended/agent_requested_end, result completed/agent_requested_end, transcript incomplete (final_input_unresolved), warnings none",
    ],
    [
      "another end reason in Lab",
      { labEndReason: "participant_stopped" },
      "expected agent_requested_end, settled as Lab ended/participant_stopped, result completed/agent_requested_end, transcript complete, warnings none",
    ],
    [
      "another outcome in Lab",
      { labOutcome: "failed" },
      "expected agent_requested_end, settled as Lab failed/agent_requested_end, result completed/agent_requested_end, transcript complete, warnings none",
    ],
    [
      "an interrupted result, for the reason Runtime gave",
      {
        labEndReason: "participant_disconnected",
        result:
          result === null
            ? null
            : { ...result, outcome: "interrupted", reason: "participant_disconnected" },
      },
      "expected agent_requested_end, settled as Lab ended/participant_disconnected, result interrupted/participant_disconnected, transcript complete, warnings none",
    ],
    [
      "an interrupted result with no reason",
      {
        labOutcome: "failed",
        labEndReason: "runtime_failed",
        result: result === null ? null : { ...result, outcome: "interrupted", reason: null },
      },
      "expected agent_requested_end, settled as Lab failed/runtime_failed, result interrupted/none, transcript complete, warnings none",
    ],
    [
      "another end reason in Runtime's result",
      { result: result === null ? null : { ...result, reason: "timebox_reached" } },
      "expected agent_requested_end, settled as Lab ended/agent_requested_end, result completed/timebox_reached, transcript complete, warnings none",
    ],
    [
      "no result from Runtime",
      { result: null },
      "expected agent_requested_end, settled as Lab ended/agent_requested_end, result none/none, transcript unknown, warnings none",
    ],
    [
      "a Run Runtime failed, naming each failure it heard live",
      {
        labOutcome: "failed",
        labEndReason: "runtime_failed",
        result:
          result === null ? null : { ...result, outcome: "interrupted", reason: "runtime_failed" },
        liveFailures: ["observation_timeout", "soniox_stream_lost (4001)"],
      },
      "expected agent_requested_end, settled as Lab failed/runtime_failed, result interrupted/runtime_failed, transcript complete, warnings none, failures heard live: observation_timeout, soniox_stream_lost (4001)",
    ],
  ])("fails a Run that did not settle cleanly, on that alone: %s", (_case, more, finding) => {
    const turns = [question, participant(answer), agent("Thank you. Goodbye.")];
    const checks = judgeFinish({
      settled: settlement("agent_requested_end", turns, more),
      answer,
      farewell: null,
      announced: ["false"],
    });

    expect(failures(checks)).toEqual([finding]);
  });

  // Fewer than three words in four of the answer is not the answer, even when each is in it.
  it.each([
    ["the answer is missing", []],
    ["only one of its words was heard", [participant("Quiet.")]],
    ["only part of it was heard", [participant("The talks were clear.")]],
    ["it was heard but ignored", [participant(answer, { ignored: true })]],
  ])("fails, on that alone, when %s", (_case, heard) => {
    const turns = [question, ...heard, agent("Thank you. Goodbye.")];
    const counted = heard.filter((turn) => !turn.ignored);

    expect(
      failures(
        judgeFinish({
          settled: settlement("agent_requested_end", turns),
          answer,
          farewell: null,
          announced: [],
        }),
      ),
    ).toEqual([
      `no participant turn holds the answer; heard ${counted.map((turn) => `"${turn.text}"`).join(", ") || "nothing"}`,
    ]);
  });
});

describe("a Stop mid-speech", () => {
  // Two phrases of two seconds; End in the middle of the second, after its first word.
  const clip = {
    text: "alpha bravo charlie delta. echo foxtrot golf hotel.",
    durationSeconds: 4,
    segments: [
      { text: "alpha bravo charlie delta.", startSeconds: 0, endSeconds: 2 },
      { text: "echo foxtrot golf hotel.", startSeconds: 2, endSeconds: 4 },
    ],
  };
  const kept = "Alpha, bravo, charlie, delta. Echo";

  type Stop = Parameters<typeof judgeStop>[0];

  const judge = (heard: string, more: Partial<Omit<Stop, "settled" | "clip">> = {}) =>
    failures(
      judgeStop({
        settled: settlement("participant_stopped", [agent("Welcome."), participant(heard)]),
        clip,
        cutoff: { atUnixMs: 10_050, seconds: 3 },
        click: { startedAt: 10_000, doneAt: 10_080 },
        playback: { connected: false, lastAudioAt: 5_000 },
        ...more,
      }),
    );

  it("passes when the microphone went off with the click and what was said before is kept", () => {
    expect(judge(kept)).toEqual([]);
  });

  it("passes when the agent was speaking at the click, and the click silenced it", () => {
    expect(judge(kept, { playback: { connected: false, lastAudioAt: 10_060 } })).toEqual([]);
  });

  it.each([
    [
      "the transcript keeps words spoken after End",
      "Alpha bravo charlie delta. Echo foxtrot golf hotel.",
      {},
      "transcript kept 49 characters of the 30 spoken before Stop (5% allowed), with 100% of its words (75% needed)",
    ],
    [
      "the transcript keeps other words of the same length",
      "Omega gamma juliett kappa iota.",
      {},
      "transcript kept 30 characters of the 30 spoken before Stop (5% allowed), with 0% of its words (75% needed)",
    ],
    [
      "the microphone went off well after the click returned",
      kept,
      { cutoff: { atUnixMs: 10_400, seconds: 3 } },
      "microphone off 400 ms after the click on End (which took 80 ms), 3.0 s into the answer",
    ],
    [
      "the microphone went off before the click",
      kept,
      { cutoff: { atUnixMs: 9_900, seconds: 3 } },
      "microphone off -100 ms after the click on End (which took 80 ms), 3.0 s into the answer",
    ],
    [
      // Audio before the click is no audio after Stop, whenever the microphone went off.
      "the microphone went off well before the click, while the agent spoke",
      kept,
      {
        cutoff: { atUnixMs: 9_000, seconds: 3 },
        playback: { connected: false, lastAudioAt: 9_500 },
      },
      "microphone off -1000 ms after the click on End (which took 80 ms), 3.0 s into the answer",
    ],
    [
      "Stop never cut the microphone",
      "Alpha bravo charlie delta. Echo foxtrot golf hotel.",
      { cutoff: { atUnixMs: null, seconds: null } },
      "the answer reached the microphone to its end: Stop never cut it",
    ],
    [
      "the page measured no agent audio",
      kept,
      { playback: { connected: false, lastAudioAt: null } },
      "the page measured no agent audio at all",
    ],
    [
      "the agent's playback stayed in the page",
      kept,
      { playback: { connected: true, lastAudioAt: 5_000 } },
      "agent playback still in the page after the Run ended",
    ],
    [
      "agent audio played after the click returned",
      kept,
      { playback: { connected: false, lastAudioAt: 10_200 } },
      "agent audio played 200 ms after the click on End",
    ],
    [
      "agent audio played on during a slow click, after the microphone went off",
      kept,
      {
        click: { startedAt: 10_000, doneAt: 11_000 },
        playback: { connected: false, lastAudioAt: 10_600 },
      },
      "agent audio played 600 ms after the click on End",
    ],
  ] as const)("fails, on that alone, when %s", (_case, heard, more, finding) => {
    expect(judge(heard, more)).toEqual([finding]);
  });
});

describe("a Stop while the agent speaks", () => {
  const passage = "The conference took place in a bright hall near the river.";

  // The agent speaks from 5 s; End is clicked at 10 s and returns 80 ms later, and the page's
  // meter reads the agent's audio last at 10.04 s, as the click silenced it.
  const speaking = [
    { active: true, atUnixMs: 5_000 },
    { active: false, atUnixMs: 10_040 },
  ];

  type StopWhileSpeaking = Parameters<typeof judgeStopWhileSpeaking>[0];

  const judge = (
    activity: Parameters<typeof activityOf>[0],
    more: Partial<Omit<StopWhileSpeaking, "activity">> = {},
  ) =>
    failures(
      judgeStopWhileSpeaking({
        settled: settlement("participant_stopped", [agent(passage, { cut: true })]),
        click: { startedAt: 10_000, doneAt: 10_080 },
        activity: activityOf(activity),
        playback: { connected: false, lastAudioAt: activity.at(-1)?.atUnixMs ?? null },
        ...more,
      }),
    );

  it("passes when the agent's audio played up to the click, and the click silenced it", () => {
    expect(judge(speaking)).toEqual([]);
  });

  // OpenAI streams a reply's text faster than the page plays it: the Record's words are no measure
  // of what played before Stop, so the judgment reads none of them.
  it.each([
    ["the whole passage, not cut", [agent(passage)]],
    ["no agent turn", []],
  ])("passes whatever the Record holds of the reply: %s", (_case, turns) => {
    expect(judge(speaking, { settled: settlement("participant_stopped", turns) })).toEqual([]);
  });

  it("passes when the click falls in a pause between two sentences", () => {
    expect(
      judge([
        { active: true, atUnixMs: 5_000 },
        { active: false, atUnixMs: 9_700 },
      ]),
    ).toEqual([]);
  });

  it.each([
    [
      // The silence after the click would then prove nothing about Stop.
      "the agent had finished speaking before the click",
      [
        { active: true, atUnixMs: 5_000 },
        { active: false, atUnixMs: 9_000 },
      ],
      {},
      "no agent audio played in the 500 ms before the click on End",
    ],
    [
      "agent audio played after the click returned",
      [
        { active: true, atUnixMs: 5_000 },
        { active: false, atUnixMs: 10_300 },
      ],
      {},
      "agent audio played 300 ms after the click on End",
    ],
    [
      "the agent's playback stayed in the page",
      speaking,
      { playback: { connected: true, lastAudioAt: 10_040 } },
      "agent playback still in the page after the Run ended",
    ],
    [
      "the Run did not settle as the participant's Stop",
      speaking,
      {
        settled: settlement("participant_stopped", [agent(passage)], {
          labOutcome: "failed",
          labEndReason: "runtime_failed",
        }),
      },
      "expected participant_stopped, settled as Lab failed/runtime_failed, result completed/participant_stopped, transcript complete, warnings none",
    ],
    [
      "Runtime's completion carries a warning",
      speaking,
      {
        settled: settlement("participant_stopped", [agent(passage)], {
          warnings: ["agent_output_not_fully_delivered"],
        }),
      },
      "expected participant_stopped, settled as Lab ended/participant_stopped, result completed/participant_stopped, transcript complete, warnings agent_output_not_fully_delivered",
    ],
  ] as const)("fails, on that alone, when %s", (_case, activity, more, finding) => {
    expect(judge(activity, more)).toEqual([finding]);
  });

  it("fails, on both, when the page measured no agent audio at all", () => {
    expect(judge([])).toEqual([
      "no agent audio played in the 500 ms before the click on End",
      "the page measured no agent audio at all",
    ]);
  });
});

describe("the page's errors", () => {
  it("passes a scenario whose page reported no error", () => {
    expect(failures([pageErrorsCheck([])])).toEqual([]);
  });

  // Voice run 48057582342: every scenario's page logged a 404 that its finding could not place.
  const favicon =
    "Console error: Failed to load resource: the server responded with a status of 404 (Not Found) (at http://localhost:8795/favicon.ico:0:0)";

  it.each([
    [
      "an uncaught exception",
      ["Uncaught exception: boom"],
      'the page reported an error: "Uncaught exception: boom"',
    ],
    [
      "a console error and the response behind it, each whole with its source",
      [favicon, "GET http://localhost:8795/_api/runs/run-1 answered 404 Not Found"],
      `the page reported 2 errors: "${favicon}", "GET http://localhost:8795/_api/runs/run-1 answered 404 Not Found"`,
    ],
  ])("fails a scenario whose page reported %s, naming each", (_case, errors, finding) => {
    expect(failures([pageErrorsCheck(errors)])).toEqual([finding]);
  });
});

describe("a time limit reached while the agent speaks", () => {
  const liveAt = 100_000;
  const closingAt = 160_500;
  const passage = agent("The conference took place in a bright hall near the river.");
  const farewellTurn = agent(farewell, { step: "closing" });

  type TimeLimit = Parameters<typeof judgeTimeLimit>[0];

  const judge = (
    activity: Parameters<typeof activityOf>[0],
    turns: readonly Turn[],
    // How long Runtime's result says the Run lasted, from live to the end of its closing.
    {
      ranMs = 85_000,
      ...more
    }: Partial<Omit<TimeLimit, "settled" | "activity">> & Readonly<{ ranMs?: number }> = {},
  ) =>
    failures(
      judgeTimeLimit({
        settled: settlement("timebox_reached", turns, {
          result: {
            outcome: "completed",
            reason: "timebox_reached",
            transcriptCompleteness: "complete",
            incompleteReasons: [],
            liveAt,
            endedAt: liveAt + ranMs,
          },
        }),
        farewell: null,
        liveAt,
        closingAt,
        announced: ["false"],
        activity: activityOf(activity),
        observedUntil: 200_000,
        limitMs: 60_000,
        maximumClosingMs: 90_000,
        ...more,
      }),
    );

  // The passage plays from 101 s to 175 s, with sentence pauses under a second.
  const passageAudio = [
    { active: true, atUnixMs: 101_000 },
    { active: false, atUnixMs: 160_000 },
    { active: true, atUnixMs: 160_700 },
    { active: false, atUnixMs: 175_000 },
  ];

  it("passes when the passage plays on into the closing and is not cut", () => {
    expect(judge(passageAudio, [passage])).toEqual([]);
  });

  it("passes with a farewell when the passage plays on and the farewell follows it in full", () => {
    expect(
      judge(
        [
          ...passageAudio,
          { active: true, atUnixMs: 176_000 },
          { active: false, atUnixMs: 179_000 },
        ],
        [passage, farewellTurn],
        { farewell, announced: ["true"] },
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "the agent had stopped speaking before the closing",
      [
        { active: true, atUnixMs: 101_000 },
        { active: false, atUnixMs: 150_000 },
      ],
      [passage],
      {},
      "the agent was not speaking when the closing began",
    ],
    [
      "the closing cut the passage",
      passageAudio,
      [{ ...passage, cut: true }],
      {},
      "the reply in flight was cut",
    ],
    [
      "the closing cut the reply in flight, the agent's second",
      passageAudio,
      [agent("Welcome."), { ...passage, cut: true }],
      {},
      "the reply in flight was cut",
    ],
    [
      // The audio stops half a second into the closing; the farewell's must not stand in for it.
      "the passage stopped as the closing began, though the farewell played after it",
      [
        { active: true, atUnixMs: 101_000 },
        { active: false, atUnixMs: 161_000 },
        { active: true, atUnixMs: 163_000 },
        { active: false, atUnixMs: 166_000 },
      ],
      [passage, farewellTurn],
      { farewell, announced: ["true"] },
      "the agent stopped speaking as the closing began",
    ],
    [
      "the passage stopped a second and a half into the closing",
      [
        { active: true, atUnixMs: 101_000 },
        { active: false, atUnixMs: 162_000 },
      ],
      [passage],
      {},
      "the agent stopped speaking as the closing began",
    ],
    [
      "the page showed the closing well after the limit",
      [
        { active: true, atUnixMs: 101_000 },
        { active: false, atUnixMs: 180_000 },
      ],
      [passage],
      { closingAt: liveAt + 66_000 },
      "closing began 66.0 s after live, Run lasted 85.0 s, for a 60.0 s limit and a closing of at most 90.0 s",
    ],
    [
      "the page showed the closing before the limit",
      [
        { active: true, atUnixMs: 101_000 },
        { active: false, atUnixMs: 180_000 },
      ],
      [passage],
      { closingAt: liveAt + 58_000 },
      "closing began 58.0 s after live, Run lasted 85.0 s, for a 60.0 s limit and a closing of at most 90.0 s",
    ],
    [
      "the Run ended before the limit",
      passageAudio,
      [passage],
      { ranMs: 59_000 },
      "closing began 60.5 s after live, Run lasted 59.0 s, for a 60.0 s limit and a closing of at most 90.0 s",
    ],
    [
      "the Run outlasted the limit and the closing's cap",
      passageAudio,
      [passage],
      { ranMs: 152_000 },
      "closing began 60.5 s after live, Run lasted 152.0 s, for a 60.0 s limit and a closing of at most 90.0 s",
    ],
  ] as const)("fails, on that alone, when %s", (_case, activity, turns, more, finding) => {
    expect(judge(activity, turns, more)).toEqual([finding]);
  });

  it("fails when the page never showed the closing, and so cannot show the agent spoke into it", () => {
    expect(judge(passageAudio, [passage], { closingAt: null })).toEqual([
      "the page never showed the closing",
      "the agent was not speaking when the closing began",
    ]);
  });
});

describe("an answer over the agent", () => {
  const clip = { startedAt: 20_000, endedAt: 22_000, cutoffSeconds: null };
  const passage = "The conference took place in a bright hall near the river.";

  const event = (
    type: string,
    atUnixMs: number,
    more: Readonly<{ responseId?: string | null; itemId?: string | null }> = {},
  ): ProviderEvent => ({ type, atUnixMs, ...more });

  const command = (name: string, id: string | null, atUnixMs: number): RuntimeCommand => ({
    command: name,
    id,
    atUnixMs,
  });

  // OpenAI hears the answer that reaches the call; the participant presses End at 50 s.
  const heard = [
    event("response.output_item.added", 15_900, { responseId: "resp-1", itemId: "item-1" }),
    event("output_audio_buffer.started", 16_000, { responseId: "resp-1" }),
    event("input_audio_buffer.speech_started", 20_100),
  ];
  // OpenAI's WebRTC call clears the agent's audio as it hears the answer.
  const clearedOnSpeech = [
    ...heard,
    event("output_audio_buffer.cleared", 20_101, { responseId: "resp-1" }),
    event("conversation.item.truncated", 20_105, { itemId: "item-1" }),
  ];

  const judge = (
    interruption: "allowed" | "not_allowed",
    transitions: Parameters<typeof activityOf>[0],
    turns: readonly Turn[],
    providerEvents: readonly ProviderEvent[] = heard,
    runtimeCommands: readonly RuntimeCommand[] = [],
    answered: Parameters<typeof judgeInterruption>[0]["clip"] = clip,
  ) =>
    failures(
      judgeInterruption({
        interruption,
        settled: settlement("participant_stopped", turns),
        answer,
        clip: answered,
        activity: activityOf(transitions),
        observedUntil: 60_000,
        providerEvents,
        runtimeCommands,
        endAt: 50_000,
      }),
    );

  // Speaking from 16 s; the answer starts at 20 s.
  const cutAt = (at: number) => [
    { active: true, atUnixMs: 16_000 },
    { active: false, atUnixMs: at },
    { active: true, atUnixMs: 25_000 },
    { active: false, atUnixMs: 27_000 },
  ];
  // Speaking from 16 s to 45 s, with sentence pauses under a second.
  const spoken = [
    { active: true, atUnixMs: 16_000 },
    { active: false, atUnixMs: 21_000 },
    { active: true, atUnixMs: 21_500 },
    { active: false, atUnixMs: 45_000 },
  ];

  it("passes allowed when the answer cuts the agent and counts", () => {
    expect(
      judge("allowed", cutAt(20_900), [
        agent(passage, { cut: true }),
        participant(answer),
        agent("Thank you. Please go on."),
      ]),
    ).toEqual([]);
  });

  it.each([
    [
      "the agent kept speaking",
      spoken,
      [agent(passage, { cut: true }), participant(answer)],
      "the agent's audio did not stop within 3 s of the answer",
    ],
    [
      "the agent's audio stopped, but the Record does not mark its reply cut",
      cutAt(20_900),
      [agent(passage), participant(answer)],
      "agent audio stopped 0.9 s after the answer began, its reply not marked cut",
    ],
    [
      "the answer did not count",
      cutAt(20_900),
      [agent(passage, { cut: true }), participant(answer, { ignored: true })],
      `no participant turn holds the answer; heard nothing`,
    ],
  ])("fails allowed, on that alone, when %s", (_case, transitions, turns, finding) => {
    expect(judge("allowed", transitions, turns)).toEqual([finding]);
  });

  // #10: not allowed, the answer leaks past the page's switch-off and reaches the call.
  const ignoredAnswer = participant(answer, { ignored: true });

  it("passes not allowed when OpenAI cut nothing: the leaked answer is ignored and the reply plays through, not cut", () => {
    expect(judge("not_allowed", spoken, [agent(passage), ignoredAnswer])).toEqual([]);
  });

  // Voice run 47372052765: OpenAI cleared the agent's audio at the answer's start and
  // truncated its reply; Runtime ignored the answer. With #10 fixed, the Record marks the reply cut.
  const clearedAt = [
    { active: true, atUnixMs: 16_000 },
    { active: false, atUnixMs: 20_180 },
  ];

  it("passes not allowed when OpenAI cleared the agent's audio and the Record marks the reply cut", () => {
    expect(
      judge(
        "not_allowed",
        clearedAt,
        [agent("The conference took place", { cut: true }), ignoredAnswer],
        clearedOnSpeech,
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "OpenAI cleared the agent's audio, but the Record does not mark the reply cut (voice run 47372052765)",
      clearedAt,
      [agent(passage), ignoredAnswer],
      clearedOnSpeech,
      "OpenAI cut the agent's audio (output_audio_buffer.cleared, conversation.item.truncated), but the Record does not mark its reply cut",
    ],
    [
      "OpenAI only truncated the reply, and the Record does not mark it cut",
      clearedAt,
      [agent(passage), ignoredAnswer],
      [...heard, event("conversation.item.truncated", 20_105)],
      "OpenAI cut the agent's audio (conversation.item.truncated), but the Record does not mark its reply cut",
    ],
    [
      "the leaked answer counted as a turn",
      clearedAt,
      [agent(passage, { cut: true }), participant(answer)],
      clearedOnSpeech,
      `the leaked answer counted as a turn: "${answer}"`,
    ],
    [
      "the leaked answer was kept as ignored, and also counted as a turn",
      clearedAt,
      [agent(passage, { cut: true }), ignoredAnswer, participant(answer)],
      clearedOnSpeech,
      `the leaked answer counted as a turn: "${answer}"`,
    ],
    [
      "the Record lost the leaked answer's words",
      clearedAt,
      [agent(passage, { cut: true }), participant("", { ignored: true })],
      clearedOnSpeech,
      `no ignored turn keeps the answer's words; ignored ""`,
    ],
    [
      "the agent's audio stopped though OpenAI cut nothing",
      cutAt(20_900),
      [agent(passage), ignoredAnswer],
      heard,
      "the agent's audio stopped during the leaked answer, though OpenAI cut nothing",
    ],
    [
      "the Record marks the reply cut though OpenAI cut nothing",
      spoken,
      [agent(passage, { cut: true }), ignoredAnswer],
      heard,
      "the agent's reply is marked cut, though OpenAI cut nothing",
    ],
    [
      "OpenAI never heard the leaked answer",
      spoken,
      [agent(passage), ignoredAnswer],
      [event("output_audio_buffer.started", 16_000)],
      "OpenAI heard no participant speech: the leak never reached the call",
    ],
    [
      "OpenAI sent events during the answer, but none for speech",
      spoken,
      [agent(passage), ignoredAnswer],
      [
        event("output_audio_buffer.started", 16_000, { responseId: "resp-1" }),
        event("response.output_audio_transcript.delta", 20_400, { responseId: "resp-1" }),
      ],
      "OpenAI heard no participant speech: the leak never reached the call",
    ],
    [
      // OpenAI's own clear before the target stopped is the target's, even unnamed.
      "OpenAI cleared the audio, unnamed, before the reply stopped, and the Record does not mark it cut",
      spoken,
      [agent(passage, { replyId: "resp-1" }), ignoredAnswer],
      [
        ...heard,
        event("response.output_audio_transcript.delta", 25_000, { responseId: "resp-1" }),
        event("output_audio_buffer.cleared", 30_000),
        event("output_audio_buffer.stopped", 45_000, { responseId: "resp-1" }),
      ],
      "OpenAI cut the agent's audio (output_audio_buffer.cleared), but the Record does not mark its reply cut",
    ],
  ])("fails not allowed, on that alone, when %s", (_case, transitions, turns, events, finding) => {
    expect(judge("not_allowed", transitions, turns, events)).toEqual([finding]);
  });

  it("fails not allowed, on that alone, when the page cut the microphone during the answer", () => {
    expect(
      judge("not_allowed", spoken, [agent(passage), ignoredAnswer], heard, [], {
        ...clip,
        cutoffSeconds: 0.5,
      }),
    ).toEqual(["the page cut the microphone 0.5 s into the answer"]);
  });

  it("judges only what OpenAI did from the answer's start until End", () => {
    // A clear before the answer, or after End (Ending's stop), is not OpenAI hearing the answer.
    const outside = [
      event("output_audio_buffer.cleared", 19_000),
      ...heard,
      event("output_audio_buffer.cleared", 50_200),
    ];

    expect(judge("not_allowed", spoken, [agent(passage), ignoredAnswer], outside)).toEqual([]);
  });

  it("does not attribute OpenAI's clear or truncation after the reply stopped to it", () => {
    // The reply played to its end at 45 s; what OpenAI clears or truncates after belongs to none.
    const afterStopped = [
      ...heard,
      event("output_audio_buffer.stopped", 45_000, { responseId: "resp-1" }),
      event("output_audio_buffer.cleared", 46_000),
      event("conversation.item.truncated", 46_005),
    ];

    expect(
      judge(
        "not_allowed",
        spoken,
        [agent(passage, { replyId: "resp-1" }), ignoredAnswer],
        afterStopped,
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "response.cancel and output_audio_buffer.clear for the active reply",
      [
        command("response.cancel", "cut.resp-1", 20_100),
        command("output_audio_buffer.clear", "clear.resp-1", 20_100),
      ],
      "Runtime cut the agent's active reply under not_allowed: response.cancel (cut.resp-1), output_audio_buffer.clear (clear.resp-1)",
    ],
    [
      "response.cancel for the active reply as if it were an unexpected one",
      [command("response.cancel", "unexpected.resp-1", 20_100)],
      "Runtime cut the agent's active reply under not_allowed: response.cancel (unexpected.resp-1)",
    ],
    [
      "response.cancel with no id",
      [command("response.cancel", null, 20_100)],
      "Runtime cut the agent's active reply under not_allowed: response.cancel",
    ],
  ])("fails not allowed, on that alone, when Runtime sends %s", (_case, commands, finding) => {
    expect(
      judge(
        "not_allowed",
        clearedAt,
        [agent("The conference took place", { cut: true, replyId: "resp-1" }), ignoredAnswer],
        clearedOnSpeech,
        commands,
      ),
    ).toEqual([finding]);
  });

  it("does not count Runtime's commands after End, nor ones that cut nothing, as cutting the reply", () => {
    expect(
      judge("not_allowed", spoken, [agent(passage, { replyId: "resp-1" }), ignoredAnswer], heard, [
        command("session.update", null, 20_100),
        command("response.cancel", "cut.resp-1", 50_000),
      ]),
    ).toEqual([]);
  });

  it("attributes provider clear and truncation to the target reply rather than an unrelated follow-up reply", () => {
    const followUpCleared = [
      ...heard,
      event("response.created", 22_500, { responseId: "resp-2" }),
      event("response.output_item.added", 22_505, { responseId: "resp-2", itemId: "item-2" }),
      event("output_audio_buffer.cleared", 22_520, { responseId: "resp-2" }),
      event("conversation.item.truncated", 22_525, { itemId: "item-2" }),
    ];

    const followUpCommands = [
      command("response.cancel", "unexpected.resp-2", 22_510),
      command("output_audio_buffer.clear", "clear.resp-2", 22_510),
    ];

    // Valid run: first played in full while Runtime cancelled/cleared the unexpected follow-up reply.
    expect(
      judge(
        "not_allowed",
        spoken,
        [agent(passage, { replyId: "resp-1" }), ignoredAnswer],
        followUpCleared,
        followUpCommands,
      ),
    ).toEqual([]);

    // Same when OpenAI answers Runtime's clear of the follow-up reply with an unnamed .cleared event.
    const unnamedFollowUpCleared = [
      ...heard,
      event("response.created", 22_500, { responseId: "resp-2" }),
      event("output_audio_buffer.cleared", 22_520),
    ];
    expect(
      judge(
        "not_allowed",
        spoken,
        [agent(passage, { replyId: "resp-1" }), ignoredAnswer],
        unnamedFollowUpCleared,
        followUpCommands,
      ),
    ).toEqual([]);

    // Faulty run: follow-up clear must not excuse first being wrongly marked cut.
    expect(
      judge(
        "not_allowed",
        spoken,
        [agent(passage, { cut: true, replyId: "resp-1" }), ignoredAnswer],
        followUpCleared,
        followUpCommands,
      ),
    ).toEqual(["the agent's reply is marked cut, though OpenAI cut nothing"]);
  });
});

describe("a leaked answer an execution does not hear over its own reply", () => {
  const clip = { startedAt: 20_000, endedAt: 22_000, cutoffSeconds: null };
  const passage = "The conference took place in a bright hall near the river.";
  // Speaking from 16 s to 45 s, with sentence pauses under a second.
  const spoken = activityOf([
    { active: true, atUnixMs: 16_000 },
    { active: false, atUnixMs: 21_000 },
    { active: true, atUnixMs: 21_500 },
    { active: false, atUnixMs: 45_000 },
  ]);

  const judge = (turns: readonly Turn[], runtimeCommands: readonly RuntimeCommand[] = []) =>
    failures(
      judgeLeakDiscarded({
        settled: settlement("participant_stopped", turns),
        answer,
        clip,
        activity: spoken,
        observedUntil: 60_000,
        runtimeCommands,
        endAt: 50_000,
      }),
    );

  it("passes when Runtime cut nothing, the reply played through and the answer counted as no turn", () => {
    expect(judge([agent(passage)])).toEqual([]);
    expect(judge([agent(passage), participant(answer, { ignored: true })])).toEqual([]);
  });

  it.each(["gemini.cancel_output", "cascade.cancel_output"])(
    "fails, on that alone, when Runtime sent %s during the answer",
    (command) => {
      expect(
        judge(
          [agent(passage)],
          [
            { command, id: "output-1", atUnixMs: 20_500 },
            // After End, the Run's ending cuts the agent: not the answer's doing.
            { command, id: "output-2", atUnixMs: 50_100 },
          ],
        ),
      ).toEqual(["Runtime cut the agent under not_allowed: output-1"]);
    },
  );

  it("fails, on that alone, when the leaked answer counted as a turn", () => {
    expect(judge([agent(passage), participant(answer)])).toEqual([
      `the leaked answer counted as a turn: "${answer}"`,
    ]);
  });
});

describe("ordered steps moving on step by step", () => {
  const steps = [
    { id: "talks", sentence: "Welcome. What did you think of the talks?", keyword: "talks" },
    { id: "venue", sentence: "Thank you. Was the venue easy to find?", keyword: "venue" },
  ];
  const tokens = (provider: string): UsageObservation[] =>
    ["input_text", "output_text"].map((measure, index) => ({
      componentRole: "decision_model",
      provider,
      model: provider === "openai" ? "gpt-5.4-mini-2026-03-17" : "qwen-3.8-27b",
      measure,
      unit: "token",
      quantity: index === 0 ? 240 : 9,
    }));
  const talks = agent("Welcome. What did you think of the talks?", { step: "talks" });
  const venue = agent("Thank you. Was the venue easy to find?", { step: "venue" });
  const closing = agent(farewell, { step: "closing" });
  const turns = [
    talks,
    participant(answer, { step: "talks" }),
    venue,
    participant(answer, { step: "venue" }),
    closing,
  ];
  const advanced: Decision = {
    step: "talks",
    turn: 1,
    source: "observation",
    observations: { stepComplete: { value: true } },
    outcome: "advance",
  };
  const finished: Decision = { step: "venue", turn: 1, source: "deterministic", outcome: "finish" };
  const decisions: Decision[] = [advanced, finished];
  const observed = {
    settled: settlement("agent_requested_end", turns),
    steps,
    decisions,
    usage: { completeness: "complete", observations: tokens("openai") },
    decisionProvider: "openai",
    toolCalls: 0,
    farewell,
    announced: ["true"],
    answer,
  };

  it("passes a run that went through each step on the decision model's answer and finished with the farewell", () => {
    expect(failures(judgeOrderedStepsProgression(observed))).toEqual([]);
  });

  it("passes a run whose decision model kept the first step for a second answer, re-asked with thanks", () => {
    // The first step asked again, its re-ask thanking the participant as the next step does.
    const stayed = [
      talks,
      participant(answer, { step: "talks" }),
      agent("Thank you. What did you think of the talks?", { step: "talks" }),
      ...turns.slice(1),
    ];

    expect(
      failures(
        judgeOrderedStepsProgression({
          ...observed,
          settled: settlement("agent_requested_end", stayed),
          decisions: [
            {
              step: "talks",
              turn: 1,
              source: "observation",
              observations: { stepComplete: { value: false } },
              outcome: "stay",
            },
            { step: "talks", turn: 2, source: "deterministic", outcome: "advance" },
            finished,
          ],
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "a step's output says a word of another step's",
      {
        settled: settlement("agent_requested_end", [
          ...turns.slice(0, 2),
          agent("Thank you for your thoughts on the talks. Was the venue easy to find?", {
            step: "venue",
          }),
          ...turns.slice(3),
        ]),
      },
      [
        `words leaked across steps: "talks" in venue's "Thank you for your thoughts on the talks. Was the venue easy to find?"`,
      ],
    ],
    [
      "the agent went back to an earlier step",
      {
        settled: settlement("agent_requested_end", [
          ...turns.slice(0, 3),
          talks,
          ...turns.slice(3),
        ]),
      },
      ["the agent's outputs did not follow the steps' order: talks, venue, talks"],
    ],
    [
      "the last step never spoke",
      {
        settled: settlement("agent_requested_end", [...turns.slice(0, 2), closing]),
        decisions: [advanced],
      },
      ["no output of venue", "turn decisions: talks observation advance"],
    ],
    [
      "no observation decided",
      {
        decisions: [
          { step: "talks", turn: 1, source: "deterministic", outcome: "advance" },
          finished,
        ],
      },
      ["turn decisions: talks deterministic advance, venue deterministic finish"],
    ],
    [
      "a reply called a tool",
      { toolCalls: 1 },
      ["the Run handled 1 tool call(s): a reply was offered a tool"],
    ],
    [
      "the decision model's tokens are on another provider",
      { usage: { completeness: "complete", observations: tokens("cerebras") } },
      [
        "expected the decision model's tokens on openai and complete usage; usage complete, decision model cerebras input_text 240, cerebras output_text 9",
      ],
    ],
    [
      "an observation's usage never settled",
      { usage: { completeness: "incomplete", observations: tokens("openai") } },
      [
        "expected the decision model's tokens on openai and complete usage; usage incomplete, decision model openai input_text 240, openai output_text 9",
      ],
    ],
    [
      "a decision names a step the Run does not have",
      { decisions: [{ ...advanced, step: "the talks were clear" }, finished] },
      [
        'turn decisions outside their closed record: [{"step":"the talks were clear","turn":1,"source":"observation","observations":{"stepComplete":{"value":true}},"outcome":"advance"}]',
      ],
    ],
  ] as const)("fails when %s", (_case, changed, finding) => {
    expect(failures(judgeOrderedStepsProgression({ ...observed, ...changed }))).toEqual(finding);
  });

  it("reports a Run that failed at its first observation by what Runtime recorded: its failure, as Runtime heard it, and what it never did", () => {
    // As a live Run fails when the decision model does not answer within the Run's 3 s wait for
    // it, which Runtime names `observation_timeout`: no decision, no decision-model token, no later
    // step and no farewell.
    const failed = judgeOrderedStepsProgression({
      ...observed,
      settled: settlement("runtime_failed", turns.slice(0, 2), {
        labOutcome: "failed",
        result: {
          outcome: "interrupted",
          reason: "runtime_failed",
          transcriptCompleteness: "complete",
          incompleteReasons: [],
          liveAt: 1_000,
          endedAt: 9_000,
        },
        liveFailures: ["observation_timeout"],
      }),
      decisions: [],
      usage: { completeness: "incomplete", observations: [] },
      announced: [],
    });

    expect(failures(failed)).toEqual([
      "expected agent_requested_end, settled as Lab failed/runtime_failed, result interrupted/runtime_failed, transcript complete, warnings none, failures heard live: observation_timeout",
      "no output of venue",
      "turn decisions: none",
      "no turn decision logged",
      "expected the decision model's tokens on openai and complete usage; usage incomplete, decision model none",
      `no closing output says "${farewell}"; closing said nothing`,
    ]);
  });
});

describe("ordered steps stopping early", () => {
  const steps = [
    {
      id: "day",
      sentence: "Welcome. Please tell me about your day at the event.",
      keyword: "event",
    },
    { id: "memory", sentence: "Thank you. What will you remember most?", keyword: "remember" },
  ];
  const request = "Actually, I need to stop the interview now. Please wrap up.";
  const asked = agent("Welcome. Please tell me about your day at the event.", { step: "day" });
  const bye = agent(farewell, { step: "closing" });
  const turns = [asked, participant(request, { step: "day" }), bye];
  const stopped: Decision = {
    step: "day",
    turn: 1,
    source: "observation",
    observations: { stepComplete: { value: false }, wantsToStop: { value: true } },
    outcome: "finish",
  };
  const observed = {
    settled: settlement("agent_requested_end", turns),
    steps,
    decisions: [stopped],
    usage: {
      completeness: "complete",
      observations: ["input_text", "output_text"].map((measure) => ({
        componentRole: "decision_model",
        provider: "cerebras",
        model: "qwen-3.8-27b",
        measure,
        unit: "token",
        quantity: 12,
      })),
    },
    decisionProvider: "cerebras",
    toolCalls: 0,
    farewell,
    announced: ["true"],
    request,
  };

  it("passes a run that finished on the participant asking to stop, with the farewell", () => {
    expect(failures(judgeOrderedStepsEarlyStop(observed))).toEqual([]);
  });

  it.each([
    [
      "the decision model did not hear the request",
      {
        decisions: [
          {
            ...stopped,
            observations: { stepComplete: { value: false }, wantsToStop: { value: false } },
            outcome: "stay",
          },
        ],
      },
      ["no decision finished on the participant wanting to stop: day observation stay"],
    ],
    [
      "a later step spoke",
      {
        settled: settlement("agent_requested_end", [
          ...turns.slice(0, 2),
          agent("Thank you. What will you remember most?", { step: "memory" }),
          bye,
        ]),
      },
      ["later steps spoke: memory"],
    ],
    [
      "the request was not heard",
      { settled: settlement("agent_requested_end", [asked, bye]) },
      ["no participant turn holds the answer; heard nothing"],
    ],
  ] as const)("fails when %s", (_case, changed, finding) => {
    expect(failures(judgeOrderedStepsEarlyStop({ ...observed, ...changed }))).toEqual(finding);
  });
});

describe("ordered steps decided by TypeSafe's Jev", () => {
  const steps = [
    {
      id: "day",
      sentence: "Welcome. Please tell me about your day at the event.",
      keyword: "event",
    },
    { id: "memory", sentence: "Thank you. What will you remember most?", keyword: "remember" },
  ];
  const request = "Actually, I need to stop the interview now. Please wrap up.";
  const turns = [
    agent("Welcome. Please tell me about your day at the event.", { step: "day" }),
    participant(request, { step: "day" }),
    agent(farewell, { step: "closing" }),
  ];
  // Jev's probability of true is logged with each value, true or false.
  const stopped: Decision = {
    step: "day",
    turn: 1,
    source: "observation",
    observations: {
      stepComplete: { value: false, probability: 0.12 },
      wantsToStop: { value: true, probability: 0.97 },
    },
    outcome: "finish",
  };
  // TypeSafe bills no output token: an account of none leaves Runtime's usage without one.
  const jevTokens = (quantity: number): UsageObservation[] => [
    {
      componentRole: "decision_model",
      provider: "typesafe",
      model: "jev-latest",
      measure: "input_text",
      unit: "token",
      quantity,
    },
  ];
  const observed = {
    settled: settlement("agent_requested_end", turns),
    steps,
    decisions: [stopped],
    usage: { completeness: "complete", observations: jevTokens(180) },
    decisionProvider: "typesafe",
    toolCalls: 0,
    farewell,
    announced: ["true"],
    request,
  };

  it("passes a run whose every observed value logged its probability of true, with Jev's input tokens and no output token", () => {
    const checks = judgeOrderedStepsEarlyStop(observed);

    expect(failures(checks)).toEqual([]);
    expect(checks.map(({ finding }) => finding)).toContain(
      "each observed value logged its probability of true: day turn 1 stepComplete false at 0.12, day turn 1 wantsToStop true at 0.97",
    );
  });

  it.each([
    [
      "an observed value was logged without its probability",
      {
        decisions: [
          {
            ...stopped,
            observations: {
              stepComplete: { value: false },
              wantsToStop: { value: true, probability: 0.97 },
            },
          },
        ],
      },
      ["observed values logged without their probability of true: day turn 1 stepComplete"],
    ],
    [
      "Jev's input tokens were not accounted",
      { usage: { completeness: "complete", observations: [] } },
      [
        "expected the decision model's tokens on typesafe and complete usage; usage complete, decision model none",
      ],
    ],
  ] as const)("fails when %s", (_case, changed, finding) => {
    expect(failures(judgeOrderedStepsEarlyStop({ ...observed, ...changed }))).toEqual(finding);
  });

  it("requires a probability on Jev alone: the language models' decisions log none", () => {
    expect(
      failures(
        judgeOrderedStepsEarlyStop({
          ...observed,
          decisions: [
            {
              ...stopped,
              observations: { stepComplete: { value: false }, wantsToStop: { value: true } },
            },
          ],
          usage: {
            completeness: "complete",
            observations: ["input_text", "output_text"].map((measure) => ({
              componentRole: "decision_model",
              provider: "cerebras",
              model: "qwen-3.8-27b",
              measure,
              unit: "token",
              quantity: 12,
            })),
          },
          decisionProvider: "cerebras",
        }),
      ),
    ).toEqual([]);
  });
});
