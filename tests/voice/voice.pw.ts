import type { VoiceBrowserSession } from "@meaningfool/browser-audio-testkit";
import { expect, test } from "@meaningfool/browser-audio-testkit/playwright";
import {
  activityOf,
  findingOf,
  judgeFinish,
  judgeInterruption,
  judgeLeakDiscarded,
  judgeOrderedStepsEarlyStop,
  judgeOrderedStepsProgression,
  judgeStop,
  judgeStopUncommitted,
  judgeStopWhileSpeaking,
  judgeTimeLimit,
  pageErrorsCheck,
  type Check,
} from "./checks.ts";
import {
  agentQuiet,
  answerTurnsOver,
  clickEnd,
  decisionsOf,
  gateOptionsOf,
  loadClip,
  orderedStepsStart,
  origins,
  prepareDirectRun,
  prepareRun,
  providerEventsOf,
  readSettlement,
  readTimeline,
  runtimeCommandsOf,
  runtimeUsageOf,
  startRun,
  timelineMoments,
  toolCallsOf,
  waitFor,
  waitForAgentSpeaking,
  waitForAnswerTurn,
  waitForEnded,
  waitForOver,
  writeEvidence,
  type DirectRunStart,
  type Evidence,
  type RunPlan,
} from "./lab.ts";
import {
  farewellFinishDescription,
  finishWithFarewellPrompt,
  longAnswerPrompt,
  longPassage,
  orderedStepsEarlyStop,
  orderedStepsProgression,
  passagePrompt,
  shortPassage,
  suiteFarewell,
} from "./prompts.ts";
import { watchPageErrors } from "../pageErrors.ts";
import {
  executions,
  scenariosOf,
  scenarioTags,
  selectCascadeProviders,
  selectExecutions,
  type Execution,
  type ExecutionId,
  type Scenario,
  type ScenarioId,
} from "./scenarios.ts";

// The live voice suite: the scenarios (./scenarios.ts) of each execution `VOICE_EXECUTION`
// selects, the shared ones and those scoped to it, each test a real conversation through Lab's
// page, or, for ordered steps on Cascade, Lab's direct runner, and Runtime, as `pnpm test:voice`
// runs them (./run.ts). The participant's microphone plays recorded answers (./audio); each test
// checks what the page heard and played and what Lab and Runtime recorded (./checks.ts), and keeps
// its evidence: evidence.json and the page's audio.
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
 * Declares the scenario's test on `execution`: its checks' finding is annotated, then every check
 * must pass. As in the Lab smoke test, the page must report no error, even when the Run still
 * ends: no uncaught exception, no console error, no response with an error status and no failed
 * request, each named with its source in the finding and the evidence (../pageErrors.ts).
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
 * Starts `start` from Lab's direct runner, recording the page's audio from then on: a Run no form
 * of Lab's page sets up.
 */
async function beginDirect({ session, evidence }: Context, start: DirectRunStart): Promise<string> {
  evidence.start = start;
  await prepareDirectRun(session.page, origins().lab, start);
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
    detail: recorded.detail,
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
  // Gemini Live commits a turn only once it heard its end, and Stop never waits for it; Cascade's
  // Stop settles the answer with Soniox (`finalize`) before the Run ends.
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
 * The executions that hear no speech over their own reply, interruption not allowed: Gemini Live
 * discards it (`NO_INTERRUPTION`) and reports none of it, and Cascade closes its speech-to-text
 * while its reply is in flight.
 */
const deafOverOwnReply: ReadonlySet<ExecutionId> = new Set(["gemini-live", "cascade"]);

/**
 * Not allowed, speech that leaks past the page's switch-off reaches the call and counts as no
 * turn (#10). OpenAI's WebRTC call may clear the agent's audio when it hears the speech:
 * then the Record marks the reply cut; otherwise the reply plays through, not cut.
 */
const leakedSpeechIgnored: ScenarioRun = async (context) => {
  const { answer, clip, click, run, activity } = await answerOverPassage(context, "not_allowed", {
    leak: true,
  });

  if (deafOverOwnReply.has(context.id))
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

/** Whether the page shows the Run's closing, its end or its failure: no answer turn follows. */
async function noAnswerTurnLeft(session: VoiceBrowserSession): Promise<boolean> {
  return answerTurnsOver(await readTimeline(session.page));
}

/**
 * Answers each of the agent's prompts with `clip`, at most `times` times: once the agent has
 * finished and the microphone is open, then until the agent speaks again, so that no answer
 * starts while the last one is being judged, and stops once the page shows the closing, the end
 * or the Run's failure, while it waits for its turn too: the closing switches the microphone off
 * for good, and a failed Run asks nothing more, so no answer turn follows either.
 */
async function answerEachPrompt(
  session: VoiceBrowserSession,
  clip: Awaited<ReturnType<typeof loadClip>>,
  times: number,
): Promise<void> {
  for (let answered = 0; answered < times; answered += 1) {
    if (!(await waitForAnswerTurn(session, () => noAnswerTurnLeft(session)))) return;
    const played = await (
      await session.playWav(clip.path, {
        id: `answer-${String(answered + 1)}`,
        requireLiveMicrophone: true,
      })
    ).completed;
    const endedAt = played.endedAtUnixMs ?? Date.now();

    await waitFor("the agent to speak again, or the Run to end", 60_000, async () => {
      const state = await session.readState();
      const last = state.incoming.lastNonzeroAtUnixMs;

      return (last !== null && last > endedAt) || (await noAnswerTurnLeft(session))
        ? true
        : undefined;
    });
  }
}

/** An ordered-steps Start of `input`, on the providers the run chose, not interrupting. */
const orderedStepsRun = (input: (typeof orderedStepsProgression)["input"]) =>
  orderedStepsStart(input, {
    interruption: "not_allowed",
    maxDurationMs: input.durationMs,
    maximumClosingDurationMs: 45_000,
  });

/** What an ordered-steps scenario judges of its Run, beside its own observations. */
function orderedStepsObserved(
  run: Awaited<ReturnType<typeof conclude>>,
  steps: readonly Readonly<{ id: string; sentence: string; keyword: string }>[],
) {
  return {
    settled: run.settled,
    steps,
    decisions: decisionsOf(run.diagnostics),
    usage: runtimeUsageOf(run.detail),
    decisionProvider: selectCascadeProviders(process.env).decisionModel,
    toolCalls: toolCallsOf(run.diagnostics),
    farewell: suiteFarewell,
    announced: timelineMoments(run.timeline).announced,
  };
}

/**
 * 5. Ordered steps on Cascade: the agent asks about the talks, and the participant answers each
 * of its prompts with the normal answer until the conversation moves on; the venue's one turn
 * then finishes it with the farewell. Each step's outputs say its sentence and no word of the
 * other's.
 */
const orderedStepsProgressionRun: ScenarioRun = async (context) => {
  const { session } = context;
  const answer = await loadClip("normal-answer");
  const runId = await beginDirect(context, await orderedStepsRun(orderedStepsProgression.input));
  // The talks take one or two answers, as the decision model judges the first; the venue one.
  await answerEachPrompt(session, answer, 3);
  // A Run that failed is judged on its record too, which says why it failed.
  await waitForOver(session.page, 120_000);
  const run = await conclude(context, runId);

  return judgeOrderedStepsProgression({
    ...orderedStepsObserved(run, orderedStepsProgression.steps),
    answer: answer.text,
  });
};

/**
 * 5. Ordered steps on Cascade stop early: asked about their day, the participant asks to stop the
 * interview, and the decision model's answer finishes it with the farewell before the next step.
 */
const orderedStepsEarlyStopRun: ScenarioRun = async (context) => {
  const { session } = context;
  const request = await loadClip("early-stop");
  const runId = await beginDirect(context, await orderedStepsRun(orderedStepsEarlyStop.input));
  await answerEachPrompt(session, request, 1);
  await waitForOver(session.page, 120_000);
  const run = await conclude(context, runId);

  return judgeOrderedStepsEarlyStop({
    ...orderedStepsObserved(run, orderedStepsEarlyStop.steps),
    request: request.text,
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
  "ordered-steps-progression": orderedStepsProgressionRun,
  "ordered-steps-early-stop": orderedStepsEarlyStopRun,
};

for (const execution of selectExecutions(process.env.VOICE_EXECUTION))
  test.describe(executions[execution].title, () => {
    for (const declared of scenariosOf(execution))
      declareScenario(execution, declared, scenarioRuns[declared.id]);
  });
