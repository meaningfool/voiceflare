// The suite's judgments: what each scenario requires of a Run, from what the page heard and played
// and what Lab and Runtime recorded. Each check states what it found, passing or not, so a run's
// report reads as its findings. Pure: ./voice.pw.ts gathers the observations.

/** A transcript turn as Lab saved it from Runtime's delivery. */
export type Turn = Readonly<{
  role: "participant" | "agent";
  text: string;
  /** Runtime's step: `closing` for the closing's output. Null for a turn saved without one. */
  step: string | null;
  /** An agent turn cut before its end. */
  cut: boolean;
  /** Participant speech Runtime ignored: spoken over the agent when it may not interrupt. */
  ignored: boolean;
  /** OpenAI's response id for an agent turn, when recorded. */
  replyId?: string | null;
}>;

/** How a Run settled: as Lab stored it, with Runtime's terminal result, and Runtime's warnings. */
export type Settlement = Readonly<{
  labOutcome: string | null;
  labEndReason: string | null;
  result: Readonly<{
    outcome: string;
    /**
     * The end reason Runtime's result names, completed or interrupted; null for a Run that failed
     * to start, or an interrupted result that names none.
     */
    reason: string | null;
    transcriptCompleteness: string | null;
    incompleteReasons: readonly string[];
    liveAt: number | null;
    endedAt: number | null;
  }> | null;
  /** The warnings on Runtime's completion of the Run; null when it reported none. */
  warnings: readonly string[] | null;
  /**
   * The failures Runtime heard while the Run was live (`runtime.live_degraded`), such as a
   * provider's timeout that failed the Run: each its error text, with the provider's code when it
   * names one.
   */
  liveFailures: readonly string[];
  turns: readonly Turn[];
}>;

type EndReason = "agent_requested_end" | "participant_stopped" | "timebox_reached";

/** A recorded answer: its text, its length and its measured phrases. */
export type Clip = Readonly<{
  text: string;
  durationSeconds: number;
  segments: readonly Readonly<{ text: string; startSeconds: number; endSeconds: number }>[];
}>;

/**
 * When the agent's audio played in the page, in Unix milliseconds: each stretch from its
 * start to its end, null while still playing when the page was last read.
 */
export type Activity = readonly Readonly<{ start: number; end: number | null }>[];

export type Check = Readonly<{ ok: boolean; finding: string }>;

/** A scenario's finding: every check's when all pass, else the failed checks'. */
export function findingOf(checks: readonly Check[]): string {
  const failed = checks.filter((check) => !check.ok);

  return (failed.length === 0 ? checks : failed).map((check) => check.finding).join("; ");
}

/** The incoming audio's transitions, as the page measured them, as stretches of playback. */
export function activityOf(
  transitions: readonly Readonly<{ active: boolean; atUnixMs: number }>[],
): Activity {
  const stretches: { start: number; end: number | null }[] = [];

  for (const transition of transitions) {
    const open = stretches.at(-1);

    if (transition.active && (open === undefined || open.end !== null))
      stretches.push({ start: transition.atUnixMs, end: null });
    else if (!transition.active && open !== undefined && open.end === null)
      open.end = transition.atUnixMs;
  }

  return stretches;
}

/** Whether audio played at some moment from `from` to `to`. */
const playedDuring = (activity: Activity, from: number, to = Infinity) =>
  activity.some(({ start, end }) => start <= to && (end ?? Infinity) >= from);

/**
 * The start of the first silence of at least `minimumMs` that begins from `from` to `to`, or null.
 * A silence after the last stretch lasts until `observedUntil`.
 */
function silenceStarting(
  activity: Activity,
  window: Readonly<{ from: number; to: number; minimumMs: number; observedUntil: number }>,
): number | null {
  for (const [index, stretch] of activity.entries()) {
    if (stretch.end === null) return null;
    const next = activity[index + 1]?.start ?? window.observedUntil;

    if (stretch.end > window.to) return null;

    if (stretch.end >= window.from && next - stretch.end >= window.minimumMs) return stretch.end;
  }

  return null;
}

/** Text as speech recognition's words: lower case, without punctuation. */
function transcriptCharacters(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The share of `expected`'s words that `heard` contains, each word counted as often as it occurs. */
function wordRecall(expected: string, heard: string): number {
  const words = transcriptCharacters(expected).split(" ").filter(Boolean);
  const available = new Map<string, number>();

  for (const word of transcriptCharacters(heard).split(" "))
    available.set(word, (available.get(word) ?? 0) + 1);
  let found = 0;

  for (const word of words) {
    const left = available.get(word) ?? 0;

    if (left > 0) {
      found++;
      available.set(word, left - 1);
    }
  }

  return words.length === 0 ? 0 : found / words.length;
}

/**
 * What a clip had said after `elapsedSeconds`: its whole phrases, then the words of the phrase in
 * progress in proportion to its progress.
 */
function spokenPrefix(clip: Clip, elapsedSeconds: number): string {
  const parts: string[] = [];

  for (const segment of clip.segments) {
    if (elapsedSeconds >= segment.endSeconds) {
      parts.push(segment.text);
      continue;
    }

    if (elapsedSeconds > segment.startSeconds) {
      const share =
        (elapsedSeconds - segment.startSeconds) / (segment.endSeconds - segment.startSeconds);
      const budget = transcriptCharacters(segment.text).length * share;
      let prefix = "";

      for (const word of segment.text.split(/\s+/)) {
        const next = prefix === "" ? word : `${prefix} ${word}`;

        if (transcriptCharacters(next).length > budget) break;
        prefix = next;
      }

      if (prefix !== "") parts.push(prefix);
    }

    break;
  }

  return parts.join(" ");
}

const quoted = (text: string) => `"${text.length > 120 ? `${text.slice(0, 117)}...` : text}"`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const agent = (turns: readonly Turn[]) => turns.filter((turn) => turn.role === "agent");
const counted = (turns: readonly Turn[]) =>
  turns.filter((turn) => turn.role === "participant" && !turn.ignored);

/** The failures Runtime heard live, for a settlement's finding that says why a Run went wrong. */
const heardLive = ({ liveFailures }: Settlement) =>
  liveFailures.length === 0 ? "" : `, failures heard live: ${liveFailures.join(", ")}`;

/**
 * A clean settlement: Lab stored the Run as ended for `reason`, Runtime's result is completed for
 * it with a complete transcript, and Runtime's completion carries no warning.
 */
function settledCleanly(settled: Settlement, reason: EndReason): Check {
  const { result, warnings } = settled;

  const ok =
    settled.labOutcome === "ended" &&
    settled.labEndReason === reason &&
    result?.outcome === "completed" &&
    result.reason === reason &&
    result.transcriptCompleteness === "complete" &&
    warnings !== null &&
    warnings.length === 0;

  if (ok)
    return { ok, finding: `settled as ${reason}: completed, transcript complete, no warning` };

  const incomplete =
    result === null || result.incompleteReasons.length === 0
      ? ""
      : ` (${result.incompleteReasons.join(", ")})`;

  return {
    ok,
    finding:
      `expected ${reason}, settled as Lab ${settled.labOutcome ?? "none"}/${settled.labEndReason ?? "none"}, ` +
      `result ${result?.outcome ?? "none"}/${result?.reason ?? "none"}, ` +
      `transcript ${result?.transcriptCompleteness ?? "unknown"}${incomplete}, ` +
      `warnings ${warnings === null ? "unknown" : warnings.join(", ") || "none"}${heardLive(settled)}`,
  };
}

/** The participant's answer was heard and counted as a turn. */
function answerCounted(turns: readonly Turn[], answer: string): Check {
  const heard = counted(turns);
  const match = heard.find((turn) => wordRecall(answer, turn.text) >= 0.75);

  return match === undefined
    ? {
        ok: false,
        finding: `no participant turn holds the answer; heard ${heard.map((turn) => quoted(turn.text)).join(", ") || "nothing"}`,
      }
    : { ok: true, finding: `answer heard as ${quoted(match.text)}` };
}

/** No agent turn was cut. */
function nothingCut(turns: readonly Turn[]): Check {
  const cut = agent(turns).find((turn) => turn.cut);

  return cut === undefined
    ? { ok: true, finding: "no agent words cut" }
    : { ok: false, finding: `agent cut at ${quoted(cut.text)}` };
}

/**
 * The closing's farewell. A run without one (`null`) closes with no closing output, and the page
 * never announced one. A run with one closes with a closing output that says it, not cut, which the
 * page announced.
 */
function farewell(
  observed: Readonly<{
    turns: readonly Turn[];
    farewell: string | null;
    announced: readonly string[];
  }>,
): Check {
  const closing = agent(observed.turns).filter((turn) => turn.step === "closing");
  const announced = observed.announced.includes("true");

  if (observed.farewell === null)
    return closing.length === 0 && !announced
      ? { ok: true, finding: "no farewell, as the run sets none" }
      : {
          ok: false,
          finding: `a farewell played though the run sets none: ${closing.map((turn) => quoted(turn.text)).join(", ") || "the page announced one"}`,
        };

  const sentence = transcriptCharacters(observed.farewell);

  const said =
    sentence === ""
      ? undefined
      : closing.find((turn) => transcriptCharacters(turn.text).includes(sentence));

  if (said !== undefined && !said.cut && announced)
    return { ok: true, finding: `farewell ${quoted(said.text)} played in full` };

  return {
    ok: false,
    finding:
      said === undefined
        ? `no closing output says ${quoted(observed.farewell)}; closing said ${closing.map((turn) => quoted(turn.text)).join(", ") || "nothing"}`
        : said.cut
          ? `farewell cut at ${quoted(said.text)}`
          : "the page never announced the farewell",
  };
}

/** 1. The agent finished on its own after the answer: with or without a farewell. */
export function judgeFinish(
  observed: Readonly<{
    settled: Settlement;
    answer: string;
    /** The run's farewell, `null` for none. */
    farewell: string | null;
    announced: readonly string[];
  }>,
): Check[] {
  const { settled } = observed;

  return [
    settledCleanly(settled, "agent_requested_end"),
    answerCounted(settled.turns, observed.answer),
    nothingCut(settled.turns),
    farewell({ turns: settled.turns, farewell: observed.farewell, announced: observed.announced }),
  ];
}

/** When the click on End started, and when it returned. */
type Click = Readonly<{ startedAt: number; doneAt: number }>;

/** The agent's playback after the Run ended: still in the page, and its last audio. */
type Playback = Readonly<{ connected: boolean; lastAudioAt: number | null }>;

/**
 * Stop silenced the agent's playback in the page (invariant 8): the page removed it, and its last
 * audio came no later than `silentBy`.
 */
function silencedByStop(playback: Playback, click: Click, silentBy: number): Check {
  return playback.lastAudioAt === null
    ? { ok: false, finding: "the page measured no agent audio at all" }
    : playback.connected
      ? { ok: false, finding: "agent playback still in the page after the Run ended" }
      : playback.lastAudioAt > silentBy
        ? {
            ok: false,
            finding: `agent audio played ${playback.lastAudioAt - click.startedAt} ms after the click on End`,
          }
        : { ok: true, finding: "agent playback removed, no audio after Stop" };
}

/** 2. Stop in the middle of the long answer. */
export function judgeStop(
  observed: Readonly<{
    settled: Settlement;
    clip: Clip;
    /** When the page stopped taking the answer from the microphone, and how far into it. */
    cutoff: Readonly<{ atUnixMs: number | null; seconds: number | null }>;
    click: Click;
    playback: Playback;
  }>,
): Check[] {
  const { settled, cutoff, click, playback } = observed;

  const microphone: Check =
    cutoff.atUnixMs === null || cutoff.seconds === null
      ? { ok: false, finding: "the answer reached the microphone to its end: Stop never cut it" }
      : {
          ok: cutoff.atUnixMs >= click.startedAt && cutoff.atUnixMs <= click.doneAt + 250,
          finding: `microphone off ${cutoff.atUnixMs - click.startedAt} ms after the click on End (which took ${click.doneAt - click.startedAt} ms), ${seconds(cutoff.seconds * 1000)} into the answer`,
        };

  // Stop silences playback in the same moment it cuts the microphone (invariant 8): the last
  // audio comes no later than the click's return, nor 250 ms after the click cut the microphone.
  const stoppedAt =
    cutoff.atUnixMs !== null && cutoff.atUnixMs >= click.startedAt ? cutoff.atUnixMs : click.doneAt;

  const silentBy = Math.min(click.doneAt, stoppedAt + 250);

  // What the participant said before the microphone went off: all of it when it never went off.
  const spoken = spokenPrefix(observed.clip, cutoff.seconds ?? observed.clip.durationSeconds);
  const expected = transcriptCharacters(spoken).length;

  const heardText = counted(settled.turns)
    .map((turn) => turn.text)
    .join(" ");

  const heard = transcriptCharacters(heardText).length;
  const recall = wordRecall(spoken, heardText);

  const kept: Check = {
    ok: expected > 0 && Math.abs(heard - expected) <= expected * 0.05 && recall >= 0.75,
    finding: `transcript kept ${heard} characters of the ${expected} spoken before Stop (5% allowed), with ${Math.round(recall * 100)}% of its words (75% needed)`,
  };

  return [
    settledCleanly(settled, "participant_stopped"),
    microphone,
    silencedByStop(playback, click, silentBy),
    kept,
  ];
}

/**
 * How recently before the click on End the agent's audio must have played for the click to count
 * as a Stop while it speaks: the page's meter reads a pause between two sentences as silence.
 */
const speakingBeforeStopMs = 500;

/**
 * 2. Stop while the agent reads a long passage: the page silences the agent's audio within the
 * click (invariant 8), and the Run settles as the participant's Stop. Only what VoiceFlare
 * controls is judged. The Record's text of the reply is not: OpenAI streams a reply's text faster
 * than the page plays its audio, so the Record may hold words, up to the whole passage, that never
 * played before Stop.
 */
export function judgeStopWhileSpeaking(
  observed: Readonly<{
    settled: Settlement;
    click: Click;
    /** The agent's audio in the page, up to the end of the Run. */
    activity: Activity;
    playback: Playback;
  }>,
): Check[] {
  const { settled, click, playback } = observed;

  // Without audio playing at the click, silence after it would prove nothing.
  const speaking = playedDuring(
    observed.activity,
    click.startedAt - speakingBeforeStopMs,
    click.startedAt,
  );

  const precondition: Check = speaking
    ? { ok: true, finding: "agent audio playing when End was clicked" }
    : {
        ok: false,
        finding: `no agent audio played in the ${speakingBeforeStopMs} ms before the click on End`,
      };

  return [
    settledCleanly(settled, "participant_stopped"),
    precondition,
    silencedByStop(playback, click, click.doneAt),
  ];
}

/**
 * The page reported no error during the scenario: no uncaught exception, console error, response
 * with an error status or failed request (../pageErrors.ts). Each error is quoted whole, so that
 * the finding keeps where it came from.
 */
export function pageErrorsCheck(errors: readonly string[]): Check {
  return errors.length === 0
    ? { ok: true, finding: "the page reported no error" }
    : {
        ok: false,
        finding: `the page reported ${errors.length === 1 ? "an error" : `${errors.length} errors`}: ${errors.map((error) => `"${error}"`).join(", ")}`,
      };
}

/** 3. The time limit is reached while the agent speaks. */
export function judgeTimeLimit(
  observed: Readonly<{
    settled: Settlement;
    /** The run's farewell, `null` for none. */
    farewell: string | null;
    /** When the page showed the Run live and its closing. */
    liveAt: number | null;
    closingAt: number | null;
    announced: readonly string[];
    activity: Activity;
    /** When the page's playback was last read. */
    observedUntil: number;
    limitMs: number;
    /** The closing's maximum duration that the run sets. */
    maximumClosingMs: number;
  }>,
): Check[] {
  const { settled, liveAt, closingAt, activity } = observed;
  const result = settled.result;

  const ranMs =
    result !== null && result.liveAt !== null && result.endedAt !== null
      ? result.endedAt - result.liveAt
      : null;

  const closedAfterMs = liveAt === null || closingAt === null ? null : closingAt - liveAt;

  // Runtime's result times the Run from live to the end of its closing, which the closing's cap
  // bounds. The page shows the closing at the limit, give or take the time it takes to reach it.
  const limit: Check = {
    ok:
      ranMs !== null &&
      ranMs >= observed.limitMs &&
      ranMs <= observed.limitMs + observed.maximumClosingMs + 1_000 &&
      closedAfterMs !== null &&
      closedAfterMs >= observed.limitMs - 1_000 &&
      closedAfterMs <= observed.limitMs + 5_000,
    finding:
      closedAfterMs === null
        ? "the page never showed the closing"
        : `closing began ${seconds(closedAfterMs)} after live, Run lasted ${ranMs === null ? "an unknown time" : seconds(ranMs)}, for a ${seconds(observed.limitMs)} limit and a closing of at most ${seconds(observed.maximumClosingMs)}`,
  };

  // The reply in flight when the closing began: the last agent turn before the closing's.
  const inFlightTurn = agent(settled.turns)
    .filter((turn) => turn.step !== "closing")
    .at(-1);

  const speaking = closingAt !== null && playedDuring(activity, closingAt - 1_500, closingAt);

  // It plays on, without stopping, until 2 s after the closing began: the farewell's audio, which
  // can only follow it, never stands in for it.
  const continued =
    closingAt !== null &&
    silenceStarting(activity, {
      from: closingAt - 1_500,
      to: closingAt + 2_000,
      minimumMs: 1_200,
      observedUntil: observed.observedUntil,
    }) === null;

  const ok = speaking && continued && inFlightTurn !== undefined && !inFlightTurn.cut;

  const inFlight: Check = {
    ok,
    finding: ok
      ? "agent speaking when the closing began, still speaking 2 s later, its reply not cut"
      : !speaking
        ? "the agent was not speaking when the closing began"
        : inFlightTurn === undefined || inFlightTurn.cut
          ? "the reply in flight was cut"
          : "the agent stopped speaking as the closing began",
  };

  return [
    settledCleanly(settled, "timebox_reached"),
    limit,
    inFlight,
    farewell({ turns: settled.turns, farewell: observed.farewell, announced: observed.announced }),
  ];
}

/** An OpenAI server event that Runtime observed, with its ids when OpenAI named them. */
export type ProviderEvent = Readonly<{
  type: string;
  atUnixMs: number;
  responseId?: string | null;
  itemId?: string | null;
}>;

/** A driver command Runtime sent in a pass, as `run.pass` records it. */
export type RuntimeCommand = Readonly<{
  command: string;
  id: string | null;
  atUnixMs: number;
}>;

/** OpenAI's events for participant speech its turn detection heard. */
const speechEvents = new Set(["input_audio_buffer.speech_started", "input_audio_buffer.committed"]);

/** OpenAI's events for agent audio it stopped or shortened. */
const cutEvents = new Set(["output_audio_buffer.cleared", "conversation.item.truncated"]);

/** Driver commands Runtime uses to cancel or clear a reply's audio. */
const cutCommands = new Set(["response.cancel", "output_audio_buffer.clear"]);

const eventTypes = (events: readonly ProviderEvent[]) =>
  [...new Set(events.map((event) => event.type))].join(", ");

/** The response id encoded in a Runtime cancel/clear command id, or null when none. */
function commandResponseId(id: string | null): string | null {
  if (id === null) return null;

  for (const prefix of ["cut.", "clear.", "unexpected."]) {
    if (id.startsWith(prefix)) {
      const rest = id.slice(prefix.length);

      return rest === "" ? null : rest;
    }
  }

  return null;
}

/** Whether a Runtime command cancels or clears the active agent reply. */
function cutsActiveReply(command: RuntimeCommand, targetResponseId: string | null): boolean {
  if (!cutCommands.has(command.command)) return false;

  if (command.id?.startsWith("cut.") === true) return true;

  if (targetResponseId === null) return true;
  const responseId = commandResponseId(command.id);

  return responseId === null || responseId === targetResponseId;
}

/**
 * The reply the answer spoke over: the first agent turn's, or else the last OpenAI started
 * by the answer's start; null when neither names one.
 */
function activeReplyId(
  first: Turn | undefined,
  providerEvents: readonly ProviderEvent[],
  answerStartedAt: number,
): string | null {
  const started = providerEvents
    .filter(
      (event) =>
        (event.type === "output_audio_buffer.started" || event.type === "response.created") &&
        event.atUnixMs <= answerStartedAt &&
        event.responseId !== undefined &&
        event.responseId !== null,
    )
    .at(-1)?.responseId;

  return first?.replyId ?? started ?? null;
}

/** Under `not_allowed`, Runtime never cancels or clears the active reply before End. */
function runtimeCutNothing(
  commands: readonly RuntimeCommand[],
  endAt: number,
  targetResponseId: string | null,
): Check {
  const runtimeCut = commands.filter(
    (command) => command.atUnixMs < endAt && cutsActiveReply(command, targetResponseId),
  );

  const formatCommand = (command: RuntimeCommand) =>
    command.id === null ? command.command : `${command.command} (${command.id})`;

  return runtimeCut.length === 0
    ? { ok: true, finding: "Runtime issued no cancel or clear for the active reply" }
    : {
        ok: false,
        finding: `Runtime cut the agent's active reply under not_allowed: ${runtimeCut.map(formatCommand).join(", ")}`,
      };
}

/** OpenAI's `.cleared` and `.truncated` events attributed to the active reply, not a follow-up. */
function targetCutEvents(
  allEvents: readonly ProviderEvent[],
  during: readonly ProviderEvent[],
  otherClearCommands: readonly RuntimeCommand[],
  targetResponseId: string | null,
  clipStartedAt: number,
  endAt: number,
): ProviderEvent[] {
  const itemResponse = new Map<string, string>();

  for (const event of allEvents) {
    if (
      event.itemId !== undefined &&
      event.itemId !== null &&
      event.responseId !== undefined &&
      event.responseId !== null
    )
      itemResponse.set(event.itemId, event.responseId);
  }

  const targetStoppedAt =
    allEvents.find(
      (event) =>
        event.type === "output_audio_buffer.stopped" &&
        event.atUnixMs >= clipStartedAt &&
        event.atUnixMs < endAt &&
        (targetResponseId === null || event.responseId === targetResponseId),
    )?.atUnixMs ?? null;

  const remainingOtherClears = [...otherClearCommands].sort((a, b) => a.atUnixMs - b.atUnixMs);
  const matched: ProviderEvent[] = [];

  for (const event of during) {
    if (!cutEvents.has(event.type)) continue;

    if (event.type === "output_audio_buffer.cleared") {
      if (event.responseId !== undefined && event.responseId !== null) {
        if (targetResponseId === null || event.responseId === targetResponseId) {
          matched.push(event);
        } else {
          const index = remainingOtherClears.findIndex(
            (command) =>
              command.atUnixMs <= event.atUnixMs &&
              commandResponseId(command.id) === event.responseId,
          );

          if (index !== -1) remainingOtherClears.splice(index, 1);
        }

        continue;
      }

      if (targetStoppedAt !== null && event.atUnixMs >= targetStoppedAt) continue;

      const clearIndex = remainingOtherClears.findIndex(
        (command) => command.atUnixMs <= event.atUnixMs,
      );

      if (clearIndex !== -1) {
        remainingOtherClears.splice(clearIndex, 1);
        continue;
      }

      matched.push(event);
      continue;
    }

    const owner =
      event.itemId !== undefined && event.itemId !== null
        ? itemResponse.get(event.itemId)
        : undefined;

    if (owner !== undefined && targetResponseId !== null) {
      if (owner === targetResponseId) matched.push(event);
      continue;
    }

    if (targetStoppedAt !== null && event.atUnixMs >= targetStoppedAt) continue;
    matched.push(event);
  }

  return matched;
}

/**
 * 4. The participant speaks over the agent, with interruption allowed or not. Not allowed,
 * the answer leaks past the page's switch-off of its microphone (#10): it reaches the call and
 * counts as no turn. OpenAI's WebRTC call may clear the agent's audio when it hears it, even
 * with `interrupt_response` off: if it cleared or truncated it, the Record must mark the reply
 * cut; if it did not, the reply plays through and is not marked cut. Runtime itself must never
 * cancel or clear the active reply under `not_allowed`.
 */
export function judgeInterruption(
  observed: Readonly<{
    interruption: "allowed" | "not_allowed";
    settled: Settlement;
    answer: string;
    clip: Readonly<{ startedAt: number; endedAt: number; cutoffSeconds: number | null }>;
    activity: Activity;
    observedUntil: number;
    /** OpenAI's server events Runtime observed. */
    providerEvents: readonly ProviderEvent[];
    /** Driver commands Runtime issued in `run.pass` diagnostics. */
    runtimeCommands: readonly RuntimeCommand[];
    /** When the participant pressed End: what follows belongs to the Run's ending. */
    endAt: number;
  }>,
): Check[] {
  const { settled, clip, activity } = observed;
  const first = agent(settled.turns)[0];
  const speaking = playedDuring(activity, clip.startedAt - 1_000, clip.startedAt);

  const precondition: Check = {
    ok: speaking && clip.cutoffSeconds === null,
    finding: !speaking
      ? "the agent was not speaking when the answer began"
      : clip.cutoffSeconds !== null
        ? `the page cut the microphone ${seconds(clip.cutoffSeconds * 1000)} into the answer`
        : `the whole answer reached the call while the agent spoke`,
  };

  if (observed.interruption === "allowed") {
    const stopped = silenceStarting(activity, {
      from: clip.startedAt,
      to: clip.startedAt + 3_000,
      minimumMs: 1_200,
      observedUntil: observed.observedUntil,
    });

    const cut: Check =
      stopped === null
        ? { ok: false, finding: "the agent's audio did not stop within 3 s of the answer" }
        : {
            ok: first?.cut === true,
            finding: `agent audio stopped ${seconds(stopped - clip.startedAt)} after the answer began, its reply ${first?.cut === true ? "marked cut" : "not marked cut"}`,
          };

    return [
      settledCleanly(settled, "participant_stopped"),
      precondition,
      cut,
      answerCounted(settled.turns, observed.answer),
    ];
  }

  const paused = silenceStarting(activity, {
    from: clip.startedAt,
    to: clip.endedAt + 1_000,
    minimumMs: 1_200,
    observedUntil: observed.observedUntil,
  });

  const kept = paused === null && playedDuring(activity, clip.endedAt + 3_000);
  const ignored = settled.turns.filter((turn) => turn.role === "participant" && turn.ignored);
  const keptWords = ignored.find((turn) => wordRecall(observed.answer, turn.text) >= 0.75);
  const countedTurns = counted(settled.turns);

  // What OpenAI did from the answer's start until End.
  const during = observed.providerEvents.filter(
    (event) => event.atUnixMs >= clip.startedAt && event.atUnixMs < observed.endAt,
  );

  const targetResponseId = activeReplyId(first, observed.providerEvents, clip.startedAt);

  const beforeEndCommands = observed.runtimeCommands.filter(
    (command) => command.atUnixMs < observed.endAt,
  );

  const otherClearCommands = beforeEndCommands.filter(
    (command) =>
      command.command === "output_audio_buffer.clear" &&
      !cutsActiveReply(command, targetResponseId),
  );

  const heard = during.filter((event) => speechEvents.has(event.type));
  const cut = targetCutEvents(
    observed.providerEvents,
    during,
    otherClearCommands,
    targetResponseId,
    clip.startedAt,
    observed.endAt,
  );

  const reached: Check = {
    ok: heard.length > 0,
    finding:
      heard.length > 0
        ? `OpenAI heard the leaked answer: ${eventTypes(heard)}`
        : "OpenAI heard no participant speech: the leak never reached the call",
  };

  const noRuntimeCut = runtimeCutNothing(
    observed.runtimeCommands,
    observed.endAt,
    targetResponseId,
  );

  const truthful: Check =
    cut.length > 0
      ? {
          ok: first?.cut === true,
          finding:
            first?.cut === true
              ? `OpenAI cut the agent's audio (${eventTypes(cut)}), and the Record marks its reply cut at ${quoted(first.text)}`
              : `OpenAI cut the agent's audio (${eventTypes(cut)}), but the Record does not mark its reply cut`,
        }
      : {
          ok: kept && first !== undefined && !first.cut,
          finding: !kept
            ? "the agent's audio stopped during the leaked answer, though OpenAI cut nothing"
            : first === undefined || first.cut
              ? "the agent's reply is marked cut, though OpenAI cut nothing"
              : "agent kept speaking through the leaked answer, its reply not cut",
        };

  return [
    settledCleanly(settled, "participant_stopped"),
    precondition,
    reached,
    noRuntimeCut,
    truthful,
    {
      ok: keptWords !== undefined && countedTurns.length === 0,
      finding:
        countedTurns.length > 0
          ? `the leaked answer counted as a turn: ${countedTurns.map((turn) => quoted(turn.text)).join(", ")}`
          : keptWords === undefined
            ? `no ignored turn keeps the answer's words; ignored ${ignored.map((turn) => quoted(turn.text)).join(", ") || "nothing"}`
            : `leaked answer kept as ignored: ${quoted(keptWords.text)}`,
    },
  ];
}

/**
 * The Run settled as the participant's Stop: Lab stored it ended so, and Runtime's result is
 * completed for it with no warning but the ones `allowed`. Whether its transcript is complete is
 * judged on its own.
 */
function stoppedByParticipant(settled: Settlement, allowed: readonly string[]): Check {
  const { result, warnings } = settled;

  const ok =
    settled.labOutcome === "ended" &&
    settled.labEndReason === "participant_stopped" &&
    result?.outcome === "completed" &&
    result.reason === "participant_stopped" &&
    warnings !== null &&
    warnings.every((warning) => allowed.includes(warning));

  return {
    ok,
    finding: ok
      ? `settled as participant_stopped: completed, ${warnings?.join(", ") || "no warning"}`
      : `expected participant_stopped, settled as Lab ${settled.labOutcome ?? "none"}/${settled.labEndReason ?? "none"}, result ${result?.outcome ?? "none"}/${result?.reason ?? "none"}, warnings ${warnings === null ? "unknown" : warnings.join(", ") || "none"}${heardLive(settled)}`,
  };
}

/**
 * 2. Stop in the middle of the long answer, on an execution whose provider commits the
 * participant's turn only once it heard its end, as Gemini Live does: Stop never waits for it.
 * The microphone goes off with the click and the page goes silent at once (invariant 8), and the
 * final input is truthful: the transcript keeps no more than was said, and either holds what was
 * said before Stop or names the participant's words still pending.
 */
export function judgeStopUncommitted(
  observed: Readonly<{
    settled: Settlement;
    clip: Clip;
    cutoff: Readonly<{ atUnixMs: number | null; seconds: number | null }>;
    click: Click;
    playback: Playback;
  }>,
): Check[] {
  const [, microphone, silenced] = judgeStop(observed);
  const { settled, cutoff } = observed;
  const spoken = spokenPrefix(observed.clip, cutoff.seconds ?? observed.clip.durationSeconds);
  const expected = transcriptCharacters(spoken).length;

  const heardText = counted(settled.turns)
    .map((turn) => turn.text)
    .join(" ");

  const heard = transcriptCharacters(heardText).length;
  const reasons = settled.result?.incompleteReasons ?? [];
  const pending =
    reasons.length > 0 && reasons.every((reason) => reason === "eligible_transcript_item_pending");
  const complete = settled.result?.transcriptCompleteness === "complete";

  const truthful: Check =
    heard > expected * 1.05
      ? {
          ok: false,
          finding: `transcript holds ${heard} characters, more than the ${expected} said before Stop`,
        }
      : complete
        ? {
            ok: expected > 0 && Math.abs(heard - expected) <= expected * 0.05,
            finding: `transcript complete, keeping ${heard} characters of the ${expected} said before Stop (5% allowed)`,
          }
        : {
            ok: pending,
            finding: pending
              ? `transcript keeps ${heard} of the ${expected} characters said before Stop, and names the words since the last committed turn pending`
              : `transcript incomplete for ${reasons.join(", ") || "no named reason"}, not the participant's pending words`,
          };

  // Words still pending are the final input settling failed for, which Runtime warns of.
  return [
    stoppedByParticipant(settled, pending ? ["final_input_may_be_incomplete"] : []),
    microphone ?? { ok: false, finding: "no microphone check" },
    silenced ?? { ok: false, finding: "no playback check" },
    truthful,
  ];
}

/**
 * The commands that cut an agent's output on the `ws-media-v1` executions, as Runtime's passes
 * name them: Gemini Live's and Cascade's.
 */
const cancelOutputCommands: ReadonlySet<string> = new Set([
  "gemini.cancel_output",
  "cascade.cancel_output",
]);

/**
 * 4. The participant speaks over the agent with interruption not allowed, on an execution that
 * hears no speech over its own reply: Gemini Live discards it under `NO_INTERRUPTION`, and Cascade
 * closes its speech-to-text while its reply is in flight. The answer leaks past the page's
 * switch-off, Runtime cuts nothing, the agent keeps speaking, its reply is not cut, and the answer
 * counts as no turn: the execution never heard it, or Runtime kept its words marked ignored.
 */
export function judgeLeakDiscarded(
  observed: Readonly<{
    settled: Settlement;
    answer: string;
    clip: Readonly<{ startedAt: number; endedAt: number; cutoffSeconds: number | null }>;
    activity: Activity;
    observedUntil: number;
    runtimeCommands: readonly RuntimeCommand[];
    endAt: number;
  }>,
): Check[] {
  const { settled, clip, activity } = observed;
  const first = agent(settled.turns)[0];
  const speaking = playedDuring(activity, clip.startedAt - 1_000, clip.startedAt);

  const precondition: Check = {
    ok: speaking && clip.cutoffSeconds === null,
    finding: !speaking
      ? "the agent was not speaking when the answer began"
      : clip.cutoffSeconds !== null
        ? `the page cut the microphone ${seconds(clip.cutoffSeconds * 1000)} into the answer`
        : "the whole answer reached the call while the agent spoke",
  };

  const cuts = observed.runtimeCommands.filter(
    (command) =>
      cancelOutputCommands.has(command.command) &&
      command.atUnixMs >= clip.startedAt &&
      command.atUnixMs < observed.endAt,
  );

  const paused = silenceStarting(activity, {
    from: clip.startedAt,
    to: clip.endedAt + 1_000,
    minimumMs: 1_200,
    observedUntil: observed.observedUntil,
  });

  const kept = paused === null && playedDuring(activity, clip.endedAt + 3_000);

  const countedAnswer = counted(settled.turns).filter(
    (turn) => wordRecall(observed.answer, turn.text) >= 0.5,
  );

  return [
    settledCleanly(settled, "participant_stopped"),
    precondition,
    cuts.length === 0
      ? { ok: true, finding: "Runtime cut nothing during the leaked answer" }
      : {
          ok: false,
          finding: `Runtime cut the agent under not_allowed: ${cuts.map((command) => command.id ?? command.command).join(", ")}`,
        },
    {
      ok: kept && first !== undefined && !first.cut,
      finding: !kept
        ? "the agent's audio stopped during the leaked answer"
        : first === undefined || first.cut
          ? "the agent's reply is marked cut"
          : "agent kept speaking through the leaked answer, its reply not cut",
    },
    countedAnswer.length === 0
      ? { ok: true, finding: "the leaked answer counted as no turn" }
      : {
          ok: false,
          finding: `the leaked answer counted as a turn: ${countedAnswer.map((turn) => quoted(turn.text)).join(", ")}`,
        },
  ];
}

/** A turn decision as Runtime logged it (`conversation.decision`): no word and no prompt text. */
export type Decision = Readonly<{
  step: string;
  turn: number;
  source: "deterministic" | "observation";
  observations?: Readonly<
    Partial<
      Record<"stepComplete" | "wantsToStop", Readonly<{ value: boolean; probability?: number }>>
    >
  >;
  outcome: "stay" | "advance" | "finish" | "reask_unheard";
}>;

/** One entry of Runtime's usage account, as its terminal result carries it. */
export type UsageObservation = Readonly<{
  componentRole: string;
  provider: string;
  model: string;
  measure: string;
  unit: string;
  quantity: number;
}>;

/** Runtime's usage account of a Run (`runtimeUsage`); null when its result carries none. */
export type RuntimeUsage = Readonly<{
  completeness: string;
  observations: readonly UsageObservation[];
}> | null;

/**
 * One step of an ordered-steps Run as a scenario writes it: its id, the sentence it says, and the
 * word of that sentence no other step says, whose presence in another step's output is a leak.
 */
type StepSentence = Readonly<{ id: string; sentence: string; keyword: string }>;

/**
 * The decision models that answer each question with its probability of true, which every
 * decision they make logs: TypeSafe's Jev, a classifier. TypeSafe bills no output token, so its
 * account of them may be 0, which Runtime's usage leaves out.
 */
const probabilisticDecisionModels: ReadonlySet<string> = new Set(["typesafe"]);

/**
 * The Run's decision model reported its tokens, on the provider the run chose, and Runtime's
 * usage account is complete: every observation's usage settled. Its input tokens are always
 * counted; its output tokens too, except on a provider that may account none
 * (`probabilisticDecisionModels`).
 */
function decisionModelUsage(usage: RuntimeUsage, provider: string): Check {
  if (usage === null) return { ok: false, finding: "Runtime's result carries no usage" };
  const decided = usage.observations.filter(
    ({ componentRole }) => componentRole === "decision_model",
  );
  const tokens = (measure: string) =>
    decided.find((entry) => entry.measure === measure && entry.provider === provider)?.quantity ??
    0;
  const ok =
    usage.completeness === "complete" &&
    tokens("input_text") > 0 &&
    (tokens("output_text") > 0 || probabilisticDecisionModels.has(provider)) &&
    decided.every((entry) => entry.provider === provider);

  return {
    ok,
    finding: ok
      ? `decision model on ${provider}: ${tokens("input_text")} input and ${tokens("output_text")} output tokens, usage complete`
      : `expected the decision model's tokens on ${provider} and complete usage; usage ${usage.completeness}, decision model ${decided.map((entry) => `${entry.provider} ${entry.measure} ${entry.quantity}`).join(", ") || "none"}`,
  };
}

/**
 * On a decision model that gives each answer's probability of true, every value an observation
 * decided on was logged with it, finite from 0 to 1, whether the value is true or false.
 */
function probabilitiesLogged(decisions: readonly Decision[]): Check {
  const observed = decisions.flatMap((decision) =>
    decision.source === "observation"
      ? Object.entries(decision.observations ?? {}).map(([name, value]) => ({
          name: `${decision.step} turn ${decision.turn} ${name}`,
          value,
        }))
      : [],
  );
  const without = observed.filter(
    ({ value }) =>
      value.probability === undefined ||
      !Number.isFinite(value.probability) ||
      value.probability < 0 ||
      value.probability > 1,
  );

  if (observed.length === 0) return { ok: false, finding: "no observed value logged" };

  return without.length === 0
    ? {
        ok: true,
        finding: `each observed value logged its probability of true: ${observed.map(({ name, value }) => `${name} ${String(value.value)} at ${String(value.probability)}`).join(", ")}`,
      }
    : {
        ok: false,
        finding: `observed values logged without their probability of true: ${without.map(({ name }) => name).join(", ")}`,
      };
}

/** The checks only a decision model that gives probabilities has: each one logged. */
const probabilityChecks = (decisions: readonly Decision[], provider: string): Check[] =>
  probabilisticDecisionModels.has(provider) ? [probabilitiesLogged(decisions)] : [];

/** No reply was offered a tool: the Run handled no tool call. */
function noToolCalled(toolCalls: number): Check {
  return toolCalls === 0
    ? { ok: true, finding: "no reply offered a tool, and none called" }
    : {
        ok: false,
        finding: `the Run handled ${toolCalls} tool call(s): a reply was offered a tool`,
      };
}

/** The fields a turn decision may hold, and those of its observed values. */
const decisionFields = new Set(["step", "turn", "source", "observations", "outcome"]);
const observedFields = new Set(["value", "probability"]);

/**
 * Each decision is the closed record Runtime logs: only its own fields, the step one of the Run's
 * steps by its id, and every observed value a boolean with at most its probability, so that no
 * participant's word and no step's sentence has a place in it.
 */
function decisionsHoldNoWords(
  decisions: readonly Decision[],
  steps: readonly StepSentence[],
): Check {
  const ids = new Set(steps.map((step) => step.id));
  const open = decisions.filter(
    (decision) =>
      !Object.keys(decision).every((field) => decisionFields.has(field)) ||
      !ids.has(decision.step) ||
      Object.entries(decision.observations ?? {}).some(
        ([name, value]) =>
          (name !== "stepComplete" && name !== "wantsToStop") ||
          !Object.keys(value).every((field) => observedFields.has(field)),
      ),
  );

  if (decisions.length === 0) return { ok: false, finding: "no turn decision logged" };

  return open.length === 0
    ? { ok: true, finding: `${decisions.length} turn decision(s) logged, closed, holding no words` }
    : { ok: false, finding: `turn decisions outside their closed record: ${JSON.stringify(open)}` };
}

/**
 * Each step's agent turns say that step's sentence and no other step's keyword, and the steps'
 * outputs come in their order, then the closing.
 */
function stepsInOrderWithNoLeak(turns: readonly Turn[], steps: readonly StepSentence[]): Check {
  const spoken = agent(turns).filter((turn) => turn.step !== "closing");
  const order = steps.map((step) => step.id);
  const indices = spoken.map((turn) => order.indexOf(turn.step ?? ""));
  const inOrder = indices.every((index, at) => index >= 0 && index >= (indices[at - 1] ?? 0));
  const leaks = spoken.flatMap((turn) => {
    const own = steps.find((step) => step.id === turn.step);

    if (own === undefined) return [];

    return steps
      .filter((step) => step.id !== own.id)
      .map((other) => transcriptCharacters(other.keyword))
      .filter((word) => transcriptCharacters(turn.text).split(" ").includes(word))
      .map((word) => `${quoted(word)} in ${turn.step ?? "none"}'s ${quoted(turn.text)}`);
  });
  const unsaid = steps.filter(
    (step) =>
      spoken.some((turn) => turn.step === step.id) &&
      !spoken.some((turn) => turn.step === step.id && wordRecall(step.sentence, turn.text) >= 0.75),
  );

  if (!inOrder)
    return {
      ok: false,
      finding: `the agent's outputs did not follow the steps' order: ${spoken.map((turn) => turn.step ?? "none").join(", ")}`,
    };

  if (leaks.length > 0)
    return { ok: false, finding: `words leaked across steps: ${leaks.join("; ")}` };

  if (unsaid.length > 0)
    return {
      ok: false,
      finding: `no output of ${unsaid.map((step) => step.id).join(", ")} says its sentence`,
    };

  return {
    ok: true,
    finding: `the agent spoke ${[...new Set(spoken.map((turn) => turn.step))].join(" then ")} in order, each step's sentence, no word of another step`,
  };
}

/** Each step had its outputs: the conversation went through every one of them. */
function everyStepSpoken(turns: readonly Turn[], steps: readonly StepSentence[]): Check {
  const missing = steps.filter((step) => !agent(turns).some((turn) => turn.step === step.id));

  return missing.length === 0
    ? { ok: true, finding: `every step spoken: ${steps.map((step) => step.id).join(", ")}` }
    : { ok: false, finding: `no output of ${missing.map((step) => step.id).join(", ")}` };
}

/** What an ordered-steps scenario observed of its Run, beside its settlement. */
type OrderedStepsObserved = Readonly<{
  settled: Settlement;
  steps: readonly StepSentence[];
  decisions: readonly Decision[];
  usage: RuntimeUsage;
  /** The decision model's provider the run chose. */
  decisionProvider: string;
  toolCalls: number;
  farewell: string | null;
  announced: readonly string[];
}>;

/**
 * 5. Ordered steps moved on step by step: each answer counted under its step, the decision model
 * asked at least once and its answer moving a step on, the last step finishing with the farewell,
 * no word of a step in another's outputs, no reply offered a tool, every decision logged without
 * words, on TypeSafe's Jev each observed value with its probability of true, and the decision
 * model's tokens accounted.
 */
export function judgeOrderedStepsProgression(
  observed: OrderedStepsObserved & Readonly<{ answer: string }>,
): Check[] {
  const { settled, steps, decisions } = observed;
  const observedDecisions = decisions.filter((decision) => decision.source === "observation");
  const last = decisions.at(-1);
  const progressed =
    observedDecisions.length > 0 &&
    decisions.some((decision) => decision.outcome === "advance") &&
    last?.outcome === "finish" &&
    last.step === steps.at(-1)?.id;

  return [
    settledCleanly(settled, "agent_requested_end"),
    answerCounted(settled.turns, observed.answer),
    everyStepSpoken(settled.turns, steps),
    stepsInOrderWithNoLeak(settled.turns, steps),
    {
      ok: progressed,
      finding: `turn decisions: ${decisions.map((decision) => `${decision.step} ${decision.source} ${decision.outcome}`).join(", ") || "none"}`,
    },
    decisionsHoldNoWords(decisions, steps),
    ...probabilityChecks(decisions, observed.decisionProvider),
    noToolCalled(observed.toolCalls),
    decisionModelUsage(observed.usage, observed.decisionProvider),
    farewell({ turns: settled.turns, farewell: observed.farewell, announced: observed.announced }),
  ];
}

/**
 * 5. Ordered steps stopped early: the participant's request to stop counted, the decision model
 * answered that they want to stop and the conversation finished on that answer, with the farewell,
 * before any later step spoke; on TypeSafe's Jev, each observed value logged with its probability
 * of true.
 */
export function judgeOrderedStepsEarlyStop(
  observed: OrderedStepsObserved & Readonly<{ request: string }>,
): Check[] {
  const { settled, steps, decisions } = observed;
  const [first] = steps;
  const later = steps
    .slice(1)
    .filter((step) => agent(settled.turns).some((turn) => turn.step === step.id));
  const stopped = decisions.find(
    (decision) =>
      decision.source === "observation" &&
      decision.observations?.wantsToStop?.value === true &&
      decision.outcome === "finish",
  );

  return [
    settledCleanly(settled, "agent_requested_end"),
    answerCounted(settled.turns, observed.request),
    stopped === undefined
      ? {
          ok: false,
          finding: `no decision finished on the participant wanting to stop: ${decisions.map((decision) => `${decision.step} ${decision.source} ${decision.outcome}`).join(", ") || "none"}`,
        }
      : { ok: true, finding: `finished on ${stopped.step}'s turn ${stopped.turn}: wants to stop` },
    later.length === 0 && first !== undefined
      ? { ok: true, finding: `stopped on ${first.id}, no later step spoken` }
      : { ok: false, finding: `later steps spoke: ${later.map((step) => step.id).join(", ")}` },
    decisionsHoldNoWords(decisions, steps),
    ...probabilityChecks(decisions, observed.decisionProvider),
    noToolCalled(observed.toolCalls),
    decisionModelUsage(observed.usage, observed.decisionProvider),
    farewell({ turns: settled.turns, farewell: observed.farewell, announced: observed.announced }),
  ];
}
