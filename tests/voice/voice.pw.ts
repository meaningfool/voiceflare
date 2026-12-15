import type { VoiceBrowserSession } from "@meaningfool/browser-audio-testkit";
import { expect, test } from "@meaningfool/browser-audio-testkit/playwright";
import {
  activityOf,
  findingOf,
  judgeFinish,
  judgeHesitation,
  judgeInterruption,
  judgeLeakDiscarded,
  judgeStop,
  judgeStopUncommitted,
  judgeStopWhileSpeaking,
  judgeTimeLimit,
  pageErrorsCheck,
  type Check,
} from "./checks.ts";
import {
  agentQuiet,
  clickEnd,
  gateOptionsOf,
  hesitationClip,
  loadClip,
  origins,
  prepareRun,
  providerEventsOf,
  readSettlement,
  readTimeline,
  runtimeCommandsOf,
  startRun,
  timelineMoments,
  turnLatenciesOf,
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
  longAnswerPrompt,
  longPassage,
  passagePrompt,
  shortPassage,
  suiteFarewell,
} from "./prompts.ts";
import { watchPageErrors } from "../pageErrors.ts";
import { turnLatenciesAnnotation } from "./report.ts";
import {
  executions,
  scenariosOf,
  scenarioTags,
  selectExecutions,
  type Execution,
  type ExecutionId,
  type Scenario,
  type ScenarioId,
} from "./scenarios.ts";

// The live voice suite: the shared scenarios (./scenarios.ts) on each execution `VOICE_EXECUTION`
// selects, each test a real conversation through Lab's page and Runtime, as `pnpm test:voice` runs
// them (./run.ts). The participant's microphone plays recorded answers (./audio); each test checks
// what the page heard and played and what Lab and Runtime recorded (./checks.ts), and keeps its
// evidence: evidence.json and the page's audio.
// A known gap's test (./scenarios.ts) runs only with VOICE_KNOWN_GAPS=1 (./playwright.config.ts).

test.use({ voiceBrowserOptions: { origin: origins().lab, captureInput: "microphone" } });

type Context = Readonly<{
  session: VoiceBrowserSession;
  evidence: Evidence;
  /** The execution's id and its entry in the registry. */
  id: ExecutionId;
  execution: Execution;
  scenario: Scenario;
  /** Where the test keeps a file of its own, such as an answer it builds. */
  outputPath: (name: string) => string;
}>;

/** What a scenario does on an execution, and the checks it ends with. */
type ScenarioRun = (context: Context) => Promise<Check[]>;

/**
 * Declares the scenario's test on `execution`: its checks' finding is annotated, with the latency
 * of each turn its Run timed when Runtime's diagnostics were read, then every check must pass. As
 * in the Lab smoke test, the page must report no error, even when the Run still ends: no uncaught
 * exception, no console error, no response with an error status and no failed request, each named
 * with its source in the finding and the evidence (../pageErrors.ts).
 */
function declareScenario(execution: ExecutionId, declared: Scenario, run: ScenarioRun): void {
  test(
    declared.title,
    { tag: scenarioTags(execution, declared) },
    async ({ voiceBrowser }, testInfo) => {
      const page = watchPageErrors(voiceBrowser.page);
      const evidence: Evidence = {
        execution,
        scenario: declared.id,
        pageErrors: page.errors,
        cancelledRequests: page.cancelled,
      };

      try {
        const context: Context = {
          session: voiceBrowser,
          evidence,
          id: execution,
          execution: executions[execution],
          scenario: declared,
          outputPath: (name) => testInfo.outputPath(name),
        };
        const checks = [...(await run(context)), pageErrorsCheck(page.errors)];
        evidence.checks = checks;

        if (evidence.runtime !== undefined)
          testInfo.annotations.push({
            type: turnLatenciesAnnotation,
            description: JSON.stringify(turnLatenciesOf(evidence.runtime.diagnostics)),
          });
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
    },
  );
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

/** The suite's farewell, and a `finish` description that leaves the closing words to it. */
const withFarewell = { farewell: suiteFarewell, finishToolDescription: farewellFinishDescription };

/**
 * 1. The agent asks one question; after the answer it finishes on its own, and the run's farewell
 * closes the conversation.
 */
const finishWithFarewell: ScenarioRun = async (context) => {
  const { session } = context;
  const answer = await loadClip("normal-answer");

  const plan: RunPlan = {
    conversation: context.execution.conversation,
    instructions: finishWithFarewellPrompt,
    ...withFarewell,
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

/**
 * 2. The participant presses End in the middle of the long answer's twelfth phrase: the page
 * goes silent at once, and what was said before End is kept. Interruption is allowed, so that a
 * reply in a pause of the answer cannot switch the microphone off before End.
 */
const stopMidSpeech: ScenarioRun = async (context) => {
  const { session } = context;
  const answer = await loadClip("long-answer");
  const phrase = answer.segments[11];

  if (phrase === undefined) throw new Error("The long answer has no twelfth phrase");
  const stopAt = (phrase.startSeconds + phrase.endSeconds) / 2;
  const plan: RunPlan = {
    conversation: context.execution.conversation,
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
  // Gemini Live commits a turn only once it heard its end, and Stop never waits for it.
  const judge = context.id === "gemini-live" ? judgeStopUncommitted : judgeStop;

  return judge({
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
};

/**
 * 2. The participant presses End while the agent reads a half-minute passage, four seconds in: the
 * page goes silent within the click (invariant 8), and the Run settles as the participant's Stop.
 * The Record's text of the passage is not judged: the provider streams it ahead of the audio.
 */
const stopWhileAgentSpeaks: ScenarioRun = async (context) => {
  const { session } = context;

  const plan: RunPlan = {
    conversation: context.execution.conversation,
    instructions: passagePrompt(shortPassage),
    unlimitedOutput: context.execution.outputCap,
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
};

/**
 * 3. A one-minute conversation whose agent opens with a passage of well over a minute: the
 * time limit is reached while it speaks, its words finish, then the farewell plays.
 */
const timeLimitWithFarewell: ScenarioRun = async (context) => {
  const { session } = context;
  const limitMs = 60_000;
  const maximumClosingSeconds = 90;

  const plan: RunPlan = {
    conversation: context.execution.conversation,
    instructions: passagePrompt(longPassage),
    maxDurationMs: limitMs,
    unlimitedOutput: context.execution.outputCap,
    maximumClosingSeconds,
    ...withFarewell,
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
    conversation: context.execution.conversation,
    instructions: passagePrompt(shortPassage),
    interruption,
    unlimitedOutput: context.execution.outputCap,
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
const interruptionAllowed: ScenarioRun = async (context) => {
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
};

/**
 * Not allowed, speech that leaks past the page's switch-off reaches the call and counts as no
 * turn (#10). OpenAI's WebRTC call may clear the agent's audio when it hears the speech:
 * then the Record marks the reply cut; otherwise the reply plays through, not cut.
 */
const leakedSpeechIgnored: ScenarioRun = async (context) => {
  const { answer, clip, click, run, activity } = await answerOverPassage(context, "not_allowed", {
    leak: true,
  });

  // Gemini Live discards speech over its own reply (`NO_INTERRUPTION`), and reports none of it.
  if (context.id === "gemini-live")
    return judgeLeakDiscarded({
      settled: run.settled,
      answer: answer.text,
      clip,
      activity,
      observedUntil: run.observedUntil,
      runtimeCommands: runtimeCommandsOf(run.diagnostics),
      endAt: click.startedAt,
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
};

/**
 * 5. The agent asks its question; the participant answers with a 1.5 s hesitation in the middle,
 * with interruption not allowed, then presses End once the agent replied: Gemini's voice detection
 * must not take the pause for the end of the turn.
 */
const hesitationNotAllowed: ScenarioRun = async (context) => {
  const { session } = context;
  const answer = await hesitationClip(context.outputPath("hesitation-answer.wav"));

  const plan: RunPlan = {
    conversation: context.execution.conversation,
    instructions: longAnswerPrompt,
    interruption: "not_allowed",
  };

  await prepareRun(session, plan);
  const runId = await begin(context, plan);
  await waitForAnswerTurn(session);
  const playing = await session.playWav(answer.path, { id: "answer", requireLiveMicrophone: true });
  const played = await playing.completed;
  const endedAt = played.endedAtUnixMs ?? Date.now();

  await waitFor("the agent to reply", 60_000, async () => {
    const state = await session.readState();
    const last = state.incoming.transitions.at(-1);

    return last !== undefined && last.atUnixMs > endedAt && agentQuiet(state, 2_000, Date.now())
      ? true
      : undefined;
  });
  await clickEnd(session.page);
  await waitForEnded(session.page, 60_000);
  const run = await conclude(context, runId);

  return judgeHesitation({
    settled: run.settled,
    answer: answer.text,
    clip: {
      startedAt: playing.startedAtUnixMs,
      endedAt,
      pauseFrom: playing.startedAtUnixMs + answer.pauseFromSeconds * 1000,
    },
    activity: activityOf(run.browser.incoming.transitions),
  });
};

/** Each scenario's run: the compiler holds the table to the scenarios (./scenarios.ts). */
const scenarioRuns: Readonly<Record<ScenarioId, ScenarioRun>> = {
  "finish-with-farewell": finishWithFarewell,
  "stop-mid-speech": stopMidSpeech,
  "stop-while-agent-speaks": stopWhileAgentSpeaks,
  "time-limit-with-farewell": timeLimitWithFarewell,
  "interruption-allowed": interruptionAllowed,
  "leaked-speech-ignored": leakedSpeechIgnored,
  "hesitation-not-allowed": hesitationNotAllowed,
};

for (const execution of selectExecutions(process.env.VOICE_EXECUTION))
  test.describe(executions[execution].title, () => {
    for (const declared of scenariosOf(execution))
      declareScenario(execution, declared, scenarioRuns[declared.id]);
  });
