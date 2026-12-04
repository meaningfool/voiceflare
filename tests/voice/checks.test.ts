import { describe, expect, it } from "vitest";
import {
  activityOf,
  judgeFinish,
  judgeInterruption,
  judgeMicrophoneOff,
  judgeStop,
  judgeTimeLimit,
  type Check,
  type Settlement,
  type Turn,
} from "./checks.ts";

// The live suite's verdicts come from these judgments, which no keyless run reaches otherwise:
// a judgment that passes a broken Run would hide the regression the paid suite exists to catch.
// Each scenario's known-good Run passes, and each failure it is meant to catch fails it.

const failures = (checks: readonly Check[]) =>
  checks.filter((check) => !check.ok).map((check) => check.finding);

const interviewer = (text: string, more: Partial<Turn> = {}): Turn => ({
  role: "interviewer",
  text,
  step: "interviewing",
  cut: false,
  ignored: false,
  ...more,
});

const participant = (text: string, more: Partial<Turn> = {}): Turn => ({
  role: "participant",
  text,
  step: "interviewing",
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
  turns,
  ...more,
});

const answer = "The talks were clear and the room was quiet.";
const sentence = "That's all for today. Thank you, and goodbye.";

describe("a normal finish", () => {
  const question = interviewer("Welcome. What did you think of the talks?");

  it("passes Goodbye when its farewell played in full after the answer", () => {
    const turns = [
      question,
      participant("The talks were clear and the room was quiet."),
      interviewer("That's all for today. Thank you and goodbye.", { step: "closing" }),
    ];

    expect(
      failures(
        judgeFinish({
          design: "goodbye",
          settled: settlement("agent_requested_end", turns),
          answer,
          closingSentence: sentence,
          announced: ["true"],
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "Goodbye's farewell was cut",
      "goodbye",
      [interviewer("That's all for today.", { step: "closing", cut: true })],
    ],
    ["Goodbye closed without its farewell", "goodbye", []],
    [
      "Original played a closing output",
      "original",
      [interviewer("That's all for today. Thank you, and goodbye.", { step: "closing" })],
    ],
  ] as const)("fails when %s", (_case, design, closing) => {
    const turns = [question, participant(answer), ...closing];
    const checks = judgeFinish({
      design,
      settled: settlement("agent_requested_end", turns),
      answer,
      closingSentence: sentence,
      announced: design === "goodbye" ? ["true"] : [],
    });

    expect(failures(checks)).not.toEqual([]);
  });

  it.each([
    ["a result warning", { warnings: ["agent_output_not_fully_delivered"] }],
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
    ],
    ["another end reason", { labEndReason: "participant_stopped" }],
  ])("fails a Run that did not settle cleanly: %s", (_case, more) => {
    const turns = [question, participant(answer), interviewer("Thank you. Goodbye.")];
    const checks = judgeFinish({
      design: "original",
      settled: settlement("agent_requested_end", turns, more),
      answer,
      closingSentence: "",
      announced: ["false"],
    });

    expect(failures(checks)).not.toEqual([]);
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
  const click = { startedAt: 10_000, doneAt: 10_080 };
  const playback = { connected: false, lastAudioAt: 5_000 };

  const judge = (heard: string, cutoffAt = 10_050) =>
    failures(
      judgeStop({
        settled: settlement("participant_stopped", [interviewer("Welcome."), participant(heard)]),
        clip,
        cutoff: { atUnixMs: cutoffAt, seconds: 3 },
        click,
        playback,
      }),
    );

  it("passes when the microphone went off with the click and what was said before is kept", () => {
    expect(judge("Alpha, bravo, charlie, delta. Echo")).toEqual([]);
  });

  it("fails when the transcript keeps words spoken after End", () => {
    expect(judge("Alpha bravo charlie delta. Echo foxtrot golf hotel.")).not.toEqual([]);
  });

  it("fails when the microphone went off well after the click returned", () => {
    expect(judge("Alpha bravo charlie delta. Echo", 10_400)).not.toEqual([]);
  });
});

describe("a time limit reached while the interviewer speaks", () => {
  const liveAt = 100_000;
  const closingAt = 160_500;
  const passage = interviewer("The conference took place in a bright hall near the river.");

  const judge = (activity: Parameters<typeof activityOf>[0], turns: readonly Turn[]) =>
    failures(
      judgeTimeLimit({
        design: "original",
        settled: settlement("timebox_reached", turns, {
          result: {
            outcome: "completed",
            reason: "timebox_reached",
            transcriptCompleteness: "complete",
            incompleteReasons: [],
            liveAt,
            endedAt: liveAt + 85_000,
          },
        }),
        closingSentence: "",
        liveAt,
        closingAt,
        announced: ["false"],
        activity: activityOf(activity),
        limitMs: 60_000,
      }),
    );

  it("passes when the passage plays on into the closing and is not cut", () => {
    expect(
      judge(
        [
          { active: true, atUnixMs: 101_000 },
          { active: false, atUnixMs: 175_000 },
        ],
        [passage],
      ),
    ).toEqual([]);
  });

  it("fails when the interviewer had stopped speaking before the closing", () => {
    expect(
      judge(
        [
          { active: true, atUnixMs: 101_000 },
          { active: false, atUnixMs: 150_000 },
        ],
        [passage],
      ),
    ).not.toEqual([]);
  });

  it("fails when the closing cut the passage", () => {
    expect(
      judge(
        [
          { active: true, atUnixMs: 101_000 },
          { active: false, atUnixMs: 175_000 },
        ],
        [{ ...passage, cut: true }],
      ),
    ).not.toEqual([]);
  });
});

describe("an answer over the interviewer", () => {
  const clip = { startedAt: 20_000, endedAt: 22_000, cutoffSeconds: null };
  const passage = "The conference took place in a bright hall near the river.";

  const judge = (
    interruption: "allowed" | "not_allowed",
    transitions: Parameters<typeof activityOf>[0],
    turns: readonly Turn[],
  ) =>
    failures(
      judgeInterruption({
        interruption,
        settled: settlement("participant_stopped", turns),
        answer,
        clip,
        activity: activityOf(transitions),
        observedUntil: 60_000,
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

  it("passes allowed when the answer cuts the interviewer and counts", () => {
    expect(
      judge("allowed", cutAt(20_900), [
        interviewer(passage, { cut: true }),
        participant(answer),
        interviewer("Thank you. Please go on."),
      ]),
    ).toEqual([]);
  });

  it("fails allowed when the interviewer kept speaking", () => {
    expect(
      judge("allowed", spoken, [interviewer(passage, { cut: true }), participant(answer)]),
    ).not.toEqual([]);
  });

  it("passes not allowed when the leaked answer is ignored and nothing is cut", () => {
    expect(
      judge("not_allowed", spoken, [interviewer(passage), participant(answer, { ignored: true })]),
    ).toEqual([]);
  });

  it.each([
    ["the leaked answer counted", [interviewer(passage), participant(answer)]],
    [
      "the interviewer was cut",
      [interviewer(passage, { cut: true }), participant(answer, { ignored: true })],
    ],
  ])("fails not allowed when %s", (_case, turns) => {
    expect(judge("not_allowed", spoken, turns)).not.toEqual([]);
  });

  it("fails not allowed when the interviewer's audio stopped during the answer", () => {
    expect(
      judge("not_allowed", cutAt(20_900), [
        interviewer(passage),
        participant(answer, { ignored: true }),
      ]),
    ).not.toEqual([]);
  });
});

describe("an answer while the interviewer speaks, interruption not allowed", () => {
  const passage = interviewer("The conference took place in a bright hall near the river.");
  const clip = { startedAt: 20_000, endedAt: 22_000 };
  const track = (atUnixMs: number, enabled: boolean, readyState = "live") => ({
    id: "microphone",
    enabled,
    readyState,
    atUnixMs,
  });
  const event = (type: string, atUnixMs: number) => ({ type, atUnixMs });

  // The interviewer speaks from 16 s to 45 s; the page switches its microphone off at 16.1 s and on
  // again at 45.3 s, and the participant presses End at 50 s.
  const protectedRun = {
    settled: settlement("participant_stopped", [passage]),
    clip,
    microphone: {
      transitions: [track(10_000, true), track(16_100, false), track(45_300, true)],
      firstSentAt: null,
      lastSentAt: null,
    },
    providerEvents: [
      event("output_audio_buffer.started", 16_000),
      event("output_audio_buffer.stopped", 45_000),
    ],
    endAt: 50_000,
    activity: activityOf([
      { active: true, atUnixMs: 16_000 },
      { active: false, atUnixMs: 21_000 },
      { active: true, atUnixMs: 21_500 },
      { active: false, atUnixMs: 45_000 },
    ]),
    observedUntil: 60_000,
  };

  it("passes when the microphone stayed off and the reply played in full", () => {
    expect(failures(judgeMicrophoneOff(protectedRun))).toEqual([]);
  });

  // Voice run 47372052765 on 703abdb: the switch-off never reached the track, OpenAI heard the
  // answer and cleared the interviewer's audio, and the Record kept the reply uncut.
  it("fails the leaked answer of voice run 47372052765 on each protection it lost", () => {
    const leaked = {
      ...protectedRun,
      settled: settlement("participant_stopped", [passage, participant(answer, { ignored: true })]),
      microphone: { transitions: [track(10_000, true)], firstSentAt: 20_036, lastSentAt: 22_076 },
      providerEvents: [
        event("output_audio_buffer.started", 16_000),
        event("input_audio_buffer.speech_started", 20_139),
        event("output_audio_buffer.cleared", 20_140),
        event("conversation.item.truncated", 20_144),
        event("input_audio_buffer.committed", 50_628),
      ],
      activity: activityOf([
        { active: true, atUnixMs: 16_000 },
        { active: false, atUnixMs: 20_236 },
      ]),
    };

    expect(failures(judgeMicrophoneOff(leaked))).toEqual([
      "the page's microphone was on during the answer, and sent it",
      "OpenAI heard the participant: input_audio_buffer.speech_started",
      "the interviewer's audio stopped during the answer",
    ]);
  });

  it.each([
    [
      "the microphone came on during the answer",
      {
        microphone: {
          transitions: [track(10_000, true), track(16_100, false), track(21_000, true)],
          firstSentAt: null,
          lastSentAt: null,
        },
      },
    ],
    [
      "OpenAI cleared the interviewer's audio, though the page played on",
      {
        providerEvents: [
          event("output_audio_buffer.started", 16_000),
          event("output_audio_buffer.cleared", 30_000),
          event("conversation.item.truncated", 30_004),
        ],
      },
    ],
    [
      "the Record marks the reply cut",
      { settled: settlement("participant_stopped", [{ ...passage, cut: true }]) },
    ],
    [
      "the Record holds participant speech",
      { settled: settlement("participant_stopped", [passage, participant(answer)]) },
    ],
  ])("fails when %s", (_case, fault) => {
    expect(failures(judgeMicrophoneOff({ ...protectedRun, ...fault }))).not.toEqual([]);
  });
});
