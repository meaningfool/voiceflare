import type { VoiceBrowserSession } from "@meaningfool/browser-audio-testkit";
import { expect, test } from "@meaningfool/browser-audio-testkit/playwright";
import {
  activityOf,
  findingOf,
  judgeFinish,
  judgeInterruption,
  judgeStop,
  judgeTimeLimit,
  type Check,
  type Design,
} from "./checks.ts";
import {
  clickEnd,
  gateOptionsOf,
  interviewerQuiet,
  loadClip,
  origins,
  prepareRun,
  readSettlement,
  readTimeline,
  startRun,
  timelineMoments,
  waitFor,
  waitForAnswerTurn,
  waitForEnded,
  waitForInterviewerSpeaking,
  writeEvidence,
  type Evidence,
  type RunPlan,
} from "./lab.ts";
import {
  goodbyeFinishPrompt,
  longAnswerPrompt,
  longPassage,
  originalFinishPrompt,
  passagePrompt,
  shortPassage,
} from "./prompts.ts";
import { scenarios, scenarioTags, type Scenario, type ScenarioId } from "./scenarios.ts";

// The live voice suite: the four scenarios of #5, each a real interview on OpenAI Realtime through
// Lab's page and Runtime, as `pnpm test:voice` runs them (./run.ts). The participant's microphone
// plays recorded answers (./audio); each test checks what the page heard and played and what Lab
// and Runtime recorded (./checks.ts), and keeps its evidence: evidence.json and the page's audio.

test.use({ voiceBrowserOptions: { origin: origins().lab, captureInput: "microphone" } });

type Context = Readonly<{ session: VoiceBrowserSession; evidence: Evidence; scenario: Scenario }>;

/** Declares the scenario's test: its checks' finding is annotated, then every check must pass. */
function scenario(id: ScenarioId, run: (context: Context) => Promise<Check[]>): void {
  const declared = scenarios.find((candidate) => candidate.id === id);

  if (declared === undefined) throw new Error(`No scenario ${id}`);

  test(declared.title, { tag: scenarioTags(declared) }, async ({ voiceBrowser }, testInfo) => {
    const evidence: Evidence = { scenario: id };

    try {
      const checks = await run({ session: voiceBrowser, evidence, scenario: declared });
      evidence.checks = checks;
      testInfo.annotations.push({ type: "finding", description: findingOf(checks) });
      expect(checks.filter((check) => !check.ok).map((check) => check.finding)).toEqual([]);
    } finally {
      // A test that failed before the Run ended still keeps what the page saw.
      if (!("browser" in evidence)) {
        evidence.browser = await voiceBrowser.readState().catch(String);
        evidence.timeline = await readTimeline(voiceBrowser.page).catch(String);
      }

      evidence.recording = await voiceBrowser.stopRecording().catch(String);
      await writeEvidence(testInfo.outputPath("evidence.json"), evidence);
    }
  });
}

/** Starts the Run as `plan` set the page up, recording the page's audio from then on. */
async function begin({ session, evidence }: Context, plan: RunPlan): Promise<string> {
  evidence.plan = plan;
  await session.startRecording();
  const runId = await startRun(session.page);
  evidence.runId = runId;

  return runId;
}

/**
 * Reads what the page, Lab and Runtime recorded of the ended Run into the evidence, and checks
 * that the Run applied the voice Gate's options exactly when its scenario runs on the Gate.
 */
async function conclude({ session, evidence, scenario: declared }: Context, runId: string) {
  const browser = await session.readState();
  const timeline = await readTimeline(session.page);
  const observedUntil = Date.now();
  Object.assign(evidence, { browser, timeline });
  const recorded = await readSettlement(runId);
  Object.assign(evidence, {
    lab: recorded.detail,
    runtime: { completion: recorded.completion, diagnostics: recorded.diagnostics },
  });
  const gate = gateOptionsOf(recorded.diagnostics);

  if ((gate?.noTools === true) !== (declared.runtime === "gate"))
    throw new Error(
      `The Run's Gate options are ${JSON.stringify(gate)}, wrong for the ${declared.runtime} Runtime`,
    );

  return { browser, timeline, observedUntil, settled: recorded.settled };
}

const designs = {
  original: "original-interview-realtime",
  goodbye: "goodbye-interview-realtime",
} as const satisfies Readonly<Record<Design, RunPlan["conversation"]>>;

/**
 * 1. The interviewer asks one question; after the answer it finishes on its own: Original with
 * its last reply and no farewell, Goodbye with Lab's closing sentence as its farewell.
 */
const normalFinish = (design: Design) => async (context: Context) => {
  const { session } = context;
  const answer = await loadClip("normal-answer");

  const plan: RunPlan = {
    conversation: designs[design],
    instructions: design === "original" ? originalFinishPrompt : goodbyeFinishPrompt,
  };

  const closingSentence = await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForAnswerTurn(session);
  await (
    await session.playWav(answer.path, { id: "answer", requireLiveMicrophone: true })
  ).completed;
  await waitForEnded(session.page, 120_000);
  const run = await conclude(context, runId);

  return judgeFinish({
    design,
    settled: run.settled,
    answer: answer.text,
    closingSentence,
    announced: timelineMoments(run.timeline).announced,
  });
};

scenario("finish-without-farewell", normalFinish("original"));
scenario("finish-with-farewell", normalFinish("goodbye"));

/**
 * 2. The participant presses End in the middle of the long answer's twelfth phrase: the page
 * goes silent at once, and what was said before End is kept. Interruption is allowed, so that a
 * reply in a pause of the answer cannot switch the microphone off before End.
 */
scenario("stop-mid-speech", async (context) => {
  const { session } = context;
  const answer = await loadClip("long-answer");
  const phrase = answer.segments[11];

  if (phrase === undefined) throw new Error("The long answer has no twelfth phrase");
  const stopAt = (phrase.startSeconds + phrase.endSeconds) / 2;
  const plan: RunPlan = {
    conversation: designs.original,
    instructions: longAnswerPrompt,
    interruption: "allowed",
  };
  await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForAnswerTurn(session);
  const playing = await session.playWav(answer.path, { id: "answer", requireLiveMicrophone: true });

  await waitFor(`the answer to reach ${stopAt.toFixed(1)} s`, 90_000, async () =>
    (await playing.progress()).elapsedSeconds >= stopAt ? true : undefined,
  );
  const click = await clickEnd(session.page);
  await waitForEnded(session.page, 60_000);
  const run = await conclude(context, runId);
  const played = run.browser.clips.find((clip) => clip.id === "answer");

  return judgeStop({
    settled: run.settled,
    clip: answer,
    cutoff: {
      atUnixMs: played?.microphoneCutoffAtUnixMs ?? null,
      seconds: played?.microphoneCutoffSeconds ?? null,
    },
    click,
    playback: {
      connected: run.browser.incoming.connectedToDocument,
      lastAudioAt: run.browser.incoming.lastNonzeroAtUnixMs,
    },
  });
});

/**
 * 3. A one-minute interview whose interviewer opens with a passage of well over a minute: the
 * time limit is reached while it speaks, its words finish, then Goodbye's farewell plays.
 */
const timeLimit = (design: Design) => async (context: Context) => {
  const { session } = context;
  const limitMs = 60_000;

  const plan: RunPlan = {
    conversation: designs[design],
    instructions: passagePrompt(longPassage),
    maxDurationMs: limitMs,
    unlimitedOutput: true,
    maximumClosingSeconds: 90,
  };

  const closingSentence = await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForEnded(session.page, limitMs + 150_000);
  const run = await conclude(context, runId);
  const moments = timelineMoments(run.timeline);

  return judgeTimeLimit({
    design,
    settled: run.settled,
    closingSentence,
    liveAt: moments.liveAt,
    closingAt: moments.closingAt,
    announced: moments.announced,
    activity: activityOf(run.browser.incoming.transitions),
    limitMs,
  });
};

scenario("time-limit-without-farewell", timeLimit("original"));
scenario("time-limit-with-farewell", timeLimit("goodbye"));

/**
 * 4. The participant answers four seconds into a half-minute passage. Allowed, the answer cuts
 * the interviewer and counts. Not allowed, the page would switch its microphone off; the test
 * makes it leak, and Runtime ignores the answer without cutting the interviewer. The participant
 * presses End once the interviewer is done.
 */
const interruption = (setting: "allowed" | "not_allowed") => async (context: Context) => {
  const { session } = context;
  const answer = await loadClip("normal-answer");

  const plan: RunPlan = {
    conversation: designs.original,
    instructions: passagePrompt(shortPassage),
    interruption: setting,
    unlimitedOutput: true,
  };

  await prepareRun(session, plan, { leak: setting === "not_allowed" });
  const runId = await begin(context, plan);
  await waitForInterviewerSpeaking(session, 4_000);
  const playing = await session.playWav(answer.path, { id: "answer", requireLiveMicrophone: true });
  const played = await playing.completed;

  await waitFor("the interviewer to finish", 90_000, async () =>
    interviewerQuiet(await session.readState(), 4_000, Date.now()) ? true : undefined,
  );
  await clickEnd(session.page);
  await waitForEnded(session.page, 60_000);
  const run = await conclude(context, runId);

  return judgeInterruption({
    interruption: setting,
    settled: run.settled,
    answer: answer.text,
    clip: {
      startedAt: playing.startedAtUnixMs,
      endedAt: played.endedAtUnixMs ?? run.observedUntil,
      cutoffSeconds: played.microphoneCutoffSeconds,
    },
    activity: activityOf(run.browser.incoming.transitions),
    observedUntil: run.observedUntil,
  });
};

scenario("interruption-allowed", interruption("allowed"));
scenario("interruption-not-allowed", interruption("not_allowed"));
