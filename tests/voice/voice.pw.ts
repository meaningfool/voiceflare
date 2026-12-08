import type { VoiceBrowserSession } from "@meaningfool/browser-audio-testkit";
import { expect, test } from "@meaningfool/browser-audio-testkit/playwright";
import {
  activityOf,
  findingOf,
  judgeFinish,
  judgeInterruption,
  judgeMicrophoneOff,
  judgeStop,
  judgeStopWhileSpeaking,
  judgeTimeLimit,
  pageErrorsCheck,
  type Check,
} from "./checks.ts";
import {
  agentQuiet,
  clickEnd,
  gateOptionsOf,
  loadClip,
  origins,
  prepareRun,
  providerEventsOf,
  readSettlement,
  readTimeline,
  runtimeCommandsOf,
  startRun,
  timelineMoments,
  waitFor,
  waitForAgentSpeaking,
  waitForAnswerTurn,
  waitForEnded,
  writeEvidence,
  type Evidence,
  type RunPlan,
} from "./lab.ts";
import {
  farewellFinishDescription,
  finishWithFarewellPrompt,
  finishWithoutFarewellPrompt,
  longAnswerPrompt,
  longPassage,
  passagePrompt,
  shortPassage,
  suiteFarewell,
} from "./prompts.ts";
import { watchPageErrors } from "../pageErrors.ts";
import { scenarios, scenarioTags, type Scenario, type ScenarioId } from "./scenarios.ts";

// The live voice suite: the four scenarios of #5 (./scenarios.ts), each test a real conversation on
// OpenAI Realtime through Lab's page and Runtime, as `pnpm test:voice` runs them (./run.ts). The
// participant's microphone plays recorded answers (./audio); each test checks what the page heard
// and played and what Lab and Runtime recorded (./checks.ts), and keeps its evidence: evidence.json
// and the page's audio.
// A known gap's test (./scenarios.ts) runs only with VOICE_KNOWN_GAPS=1 (./playwright.config.ts).

test.use({ voiceBrowserOptions: { origin: origins().lab, captureInput: "microphone" } });

type Context = Readonly<{ session: VoiceBrowserSession; evidence: Evidence; scenario: Scenario }>;

/**
 * Declares the scenario's test: its checks' finding is annotated, then every check must pass. As in
 * the Lab smoke test, the page must report no error, even when the Run still ends: no uncaught
 * exception, no console error, no response with an error status and no failed request, each named
 * with its source in the finding and the evidence (../pageErrors.ts).
 */
function scenario(id: ScenarioId, run: (context: Context) => Promise<Check[]>): void {
  const declared = scenarios.find((candidate) => candidate.id === id);

  if (declared === undefined) throw new Error(`No scenario ${id}`);

  test(declared.title, { tag: scenarioTags(declared) }, async ({ voiceBrowser }, testInfo) => {
    const page = watchPageErrors(voiceBrowser.page);
    const evidence: Evidence = {
      scenario: id,
      pageErrors: page.errors,
      cancelledRequests: page.cancelled,
    };

    try {
      const checks = [
        ...(await run({ session: voiceBrowser, evidence, scenario: declared })),
        pageErrorsCheck(page.errors),
      ];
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

  return {
    browser,
    timeline,
    observedUntil,
    settled: recorded.settled,
    diagnostics: recorded.diagnostics,
  };
}

/** Every scenario runs on the one combination, provider-led on Realtime. */
const conversation = "provider-led-realtime";

/** Whether a run closes with a farewell. */
type Closing = "without-farewell" | "with-farewell";

/** A run with a farewell sets it, and a `finish` description that leaves the farewell to it. */
const closingPlan = (closing: Closing) =>
  closing === "with-farewell"
    ? { farewell: suiteFarewell, finishToolDescription: farewellFinishDescription }
    : {};

/**
 * 1. The agent asks one question; after the answer it finishes on its own: without a
 * farewell with its last reply, with one with the run's farewell.
 */
const normalFinish = (closing: Closing) => async (context: Context) => {
  const { session } = context;
  const answer = await loadClip("normal-answer");

  const plan: RunPlan = {
    conversation,
    instructions:
      closing === "with-farewell" ? finishWithFarewellPrompt : finishWithoutFarewellPrompt,
    ...closingPlan(closing),
  };

  const farewell = await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForAnswerTurn(session);
  await (
    await session.playWav(answer.path, { id: "answer", requireLiveMicrophone: true })
  ).completed;
  await waitForEnded(session.page, 120_000);
  const run = await conclude(context, runId);

  return judgeFinish({
    settled: run.settled,
    answer: answer.text,
    farewell,
    announced: timelineMoments(run.timeline).announced,
  });
};

scenario("finish-without-farewell", normalFinish("without-farewell"));
scenario("finish-with-farewell", normalFinish("with-farewell"));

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
    conversation,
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
 * 2. The participant presses End while the agent reads a half-minute passage, four seconds in: the
 * page goes silent within the click (invariant 8), and the Run settles as the participant's Stop.
 * The Record's text of the passage is not judged: OpenAI streams it ahead of the audio.
 */
scenario("stop-while-agent-speaks", async (context) => {
  const { session } = context;

  const plan: RunPlan = {
    conversation,
    instructions: passagePrompt(shortPassage),
    unlimitedOutput: true,
  };

  await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForAgentSpeaking(session, 4_000);
  const click = await clickEnd(session.page);
  await waitForEnded(session.page, 60_000);
  const run = await conclude(context, runId);

  return judgeStopWhileSpeaking({
    settled: run.settled,
    click,
    activity: activityOf(run.browser.incoming.transitions),
    playback: {
      connected: run.browser.incoming.connectedToDocument,
      lastAudioAt: run.browser.incoming.lastNonzeroAtUnixMs,
    },
  });
});

/**
 * 3. A one-minute conversation whose agent opens with a passage of well over a minute: the
 * time limit is reached while it speaks, its words finish, then the farewell plays, if any.
 */
const timeLimit = (closing: Closing) => async (context: Context) => {
  const { session } = context;
  const limitMs = 60_000;
  const maximumClosingSeconds = 90;

  const plan: RunPlan = {
    conversation,
    instructions: passagePrompt(longPassage),
    maxDurationMs: limitMs,
    unlimitedOutput: true,
    maximumClosingSeconds,
    ...closingPlan(closing),
  };

  const farewell = await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForEnded(session.page, limitMs + 150_000);
  const run = await conclude(context, runId);
  const moments = timelineMoments(run.timeline);

  return judgeTimeLimit({
    settled: run.settled,
    farewell,
    liveAt: moments.liveAt,
    closingAt: moments.closingAt,
    announced: moments.announced,
    activity: activityOf(run.browser.incoming.transitions),
    observedUntil: run.observedUntil,
    limitMs,
    maximumClosingMs: maximumClosingSeconds * 1000,
  });
};

scenario("time-limit-without-farewell", timeLimit("without-farewell"));
scenario("time-limit-with-farewell", timeLimit("with-farewell"));

/**
 * 4. The participant answers four seconds into a half-minute passage, then presses End once the
 * agent is done. With `leak`, the page's switch-off of its microphone never reaches the
 * track.
 */
async function answerOverPassage(
  context: Context,
  interruption: "allowed" | "not_allowed",
  options: Readonly<{ leak?: boolean }> = {},
) {
  const { session } = context;
  const answer = await loadClip("normal-answer");

  const plan: RunPlan = {
    conversation,
    instructions: passagePrompt(shortPassage),
    interruption,
    unlimitedOutput: true,
  };

  await prepareRun(session, plan, options);
  const runId = await begin(context, plan);
  await waitForAgentSpeaking(session, 4_000);
  // Not allowed, the page has switched its microphone off by now, unless it leaks.
  const live = interruption === "allowed" || options.leak === true;
  const playing = await session.playWav(answer.path, { id: "answer", requireLiveMicrophone: live });
  const played = await playing.completed;

  await waitFor("the agent to finish", 90_000, async () =>
    agentQuiet(await session.readState(), 4_000, Date.now()) ? true : undefined,
  );
  const click = await clickEnd(session.page);
  await waitForEnded(session.page, 60_000);
  const run = await conclude(context, runId);

  const clip = {
    startedAt: playing.startedAtUnixMs,
    endedAt: played.endedAtUnixMs ?? run.observedUntil,
    cutoffSeconds: played.microphoneCutoffSeconds,
    completed: played.state === "completed",
  };

  return { answer, clip, click, run, activity: activityOf(run.browser.incoming.transitions) };
}

/** Allowed, the answer cuts the agent and counts. */
scenario("interruption-allowed", async (context) => {
  const { answer, clip, click, run, activity } = await answerOverPassage(context, "allowed");

  return judgeInterruption({
    interruption: "allowed",
    settled: run.settled,
    answer: answer.text,
    clip,
    activity,
    observedUntil: run.observedUntil,
    providerEvents: providerEventsOf(run.diagnostics),
    runtimeCommands: runtimeCommandsOf(run.diagnostics),
    endAt: click.startedAt,
  });
});

/**
 * Not allowed, the page switches its microphone off while the agent speaks: the answer never
 * reaches the call, and the agent's reply plays in full.
 */
scenario("interruption-not-allowed", async (context) => {
  const { clip, click, run, activity } = await answerOverPassage(context, "not_allowed");

  return judgeMicrophoneOff({
    settled: run.settled,
    clip,
    microphone: {
      transitions: run.browser.trackTransitions,
      firstSentAt: run.browser.microphone.firstNonzeroAtUnixMs,
      lastSentAt: run.browser.microphone.lastNonzeroAtUnixMs,
    },
    providerEvents: providerEventsOf(run.diagnostics),
    runtimeCommands: runtimeCommandsOf(run.diagnostics),
    endAt: click.startedAt,
    activity,
    observedUntil: run.observedUntil,
  });
});

/**
 * Not allowed, speech that leaks past the page's switch-off reaches the call and counts as no
 * turn (#10). OpenAI's WebRTC call may clear the agent's audio when it hears the speech:
 * then the Record marks the reply cut; otherwise the reply plays through, not cut.
 */
scenario("leaked-speech-ignored", async (context) => {
  const { answer, clip, click, run, activity } = await answerOverPassage(context, "not_allowed", {
    leak: true,
  });

  return judgeInterruption({
    interruption: "not_allowed",
    settled: run.settled,
    answer: answer.text,
    clip,
    activity,
    observedUntil: run.observedUntil,
    providerEvents: providerEventsOf(run.diagnostics),
    runtimeCommands: runtimeCommandsOf(run.diagnostics),
    endAt: click.startedAt,
  });
});
