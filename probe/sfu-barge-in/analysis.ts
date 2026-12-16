/**
 * Throwaway probe for #136: turns the page's tone crossings and the object's marks into the
 * numbers the research note reports. Every time is on the runner's wall clock, in milliseconds; a
 * cancel's zero is the object's `Date.now()` just after `output.cancelled` left it.
 */
import type { Dump, InboundStats, Mark, ToneEvent, Trial } from "./probeApi.ts";

export type Summary = Readonly<{
  n: number;
  p50: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
}>;

const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

/** p50 and p95 by nearest rank. */
export function summary(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p: number) =>
    sorted.length === 0 ? null : (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null);

  return {
    n: sorted.length,
    p50: round(rank(0.5)),
    p95: round(rank(0.95)),
    min: round(sorted[0] ?? null),
    max: round(sorted.at(-1) ?? null),
    mean: round(sorted.length === 0 ? null : sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

type Tap = "player" | "raw";

const own = (events: readonly ToneEvent[], tap: Tap, freq: number, level: number) =>
  events.filter((e) => e.tap === tap && e.freq === freq && e.level === level);

/**
 * How long after `from` the tone was last heard, up to `until`: 0 when it was already off, null
 * when it was still on at `until`.
 */
export function tail(
  events: readonly ToneEvent[],
  tap: Tap,
  freq: number,
  level: number,
  from: number,
  until: number,
): number | null {
  const mine = own(events, tap, freq, level);
  const before = mine.filter((e) => e.at <= from).at(-1);
  const within = mine.filter((e) => e.at > from && e.at <= until);
  const endsOn = within.at(-1)?.on ?? before?.on ?? false;

  if (endsOn) return null;
  const lastOff = within.filter((e) => !e.on).at(-1);

  return lastOff === undefined ? 0 : lastOff.at - from;
}

/** How long the tone was on between `from` and `until`. */
export function onTime(
  events: readonly ToneEvent[],
  tap: Tap,
  freq: number,
  level: number,
  from: number,
  until: number,
): number {
  const mine = own(events, tap, freq, level);
  let on = mine.filter((e) => e.at <= from).at(-1)?.on ?? false;
  let since = from;
  let total = 0;

  for (const event of mine.filter((e) => e.at > from && e.at <= until)) {
    if (on && !event.on) total += event.at - since;

    if (!on && event.on) since = event.at;
    on = event.on;
  }

  return on ? total + until - since : total;
}

function firstOn(events: readonly ToneEvent[], tap: Tap, freq: number, after: number) {
  return own(events, tap, freq, 0).find((e) => e.on && e.at > after)?.at ?? null;
}

export type SeriesShape = Readonly<{
  name: string;
  transport: "ws" | "sfu";
  mode: "pause" | "chain";
  mute: boolean;
}>;

export type SeriesResult = Readonly<{
  name: string;
  transport: "ws" | "sfu";
  mode: "pause" | "chain";
  mute: boolean;
  cancels: number;
  /** Cancels whose marks never came back. */
  missing: number;
  /** Cancels after which the player still heard the tone at the end of the window. */
  unfinished: number;
  /** From `output.cancelled` leaving the object to the player's last tone above -20 dB. */
  heardTailMs: Summary;
  heardTailMinus30dBMs: Summary;
  /** WebRTC: from the cancel to the last stale tone arriving, muted or not (-20 dB). */
  staleQueueDepthMs: Summary | null;
  staleQueueDepthMinus30dBMs: Summary | null;
  /** WebRTC: RTP packets in the 900 ms from 300 ms after a cancel, with no output sending. */
  packetsReceivedIn900msGap: Summary | null;
  /** Chain: from the last stale tone to the next output's first tone, on the raw tap. */
  nextOnsetAfterStaleEndMs: Summary | null;
  /** Strategy C: from the cancel to the page muting the player. */
  muteAfterCancelMs: Summary | null;
  /** Strategy C: the cancelled output's tone the player heard after the next output unmuted it. */
  staleLeakedAfterUnmuteMs: Summary | null;
  /** Strategy C: how long stale audio kept arriving after the unmute. */
  staleStillArrivingAtUnmuteMs: Summary | null;
  /** From the object starting an output to its first tone heard. */
  firstAudioMs: Summary;
  heardTailsMs: readonly number[];
}>;

const cancelOf = (marks: readonly Mark[], outputId: string) =>
  marks.find((m) => m.type === "probe.cancelled" && m.outputId === outputId);
const startOf = (marks: readonly Mark[], outputId: string) =>
  marks.find((m) => m.type === "probe.started" && m.outputId === outputId);

export function analyseSeries(
  shape: SeriesShape,
  trials: readonly Trial[],
  dump: Dump,
): SeriesResult {
  const events = dump.toneEvents;
  const sfu = shape.transport === "sfu";
  const chain = shape.mode === "chain";
  const onsetTap: Tap = sfu ? "raw" : "player";
  const heard: number[] = [];
  const heardQuiet: number[] = [];
  const stale: number[] = [];
  const staleQuiet: number[] = [];
  const firstAudio: number[] = [];
  const muteAfterCancel: number[] = [];
  const leak: number[] = [];
  const staleAfterUnmute: number[] = [];
  const nextAfterStale: number[] = [];
  const packets: number[] = [];
  let unfinished = 0;
  let missing = 0;

  trials.forEach((trial, index) => {
    const at = cancelOf(dump.marks, trial.outputId)?.at;
    const startedAt = startOf(dump.marks, trial.outputId)?.at;

    if (at === undefined || startedAt === undefined) {
      missing += 1;
      return;
    }
    const nextTrial = trials[index + 1];
    const nextCancelAt = chain ? cancelOf(dump.marks, nextTrial?.outputId ?? "")?.at : undefined;
    const until = nextCancelAt === undefined ? at + 1_500 : Math.min(at + 2_000, nextCancelAt);
    const first = firstOn(events, onsetTap, trial.freq, startedAt);

    if (first !== null && first < at) firstAudio.push(first - startedAt);
    const heardTail = tail(events, "player", trial.freq, 0, at, until);
    const heardTailQuiet = tail(events, "player", trial.freq, 1, at, until);

    if (heardTail === null) unfinished += 1;
    else heard.push(heardTail);

    if (heardTailQuiet !== null) heardQuiet.push(heardTailQuiet);

    if (!sfu) return;
    const staleTail = tail(events, "raw", trial.freq, 0, at, until);
    const staleTailQuiet = tail(events, "raw", trial.freq, 1, at, until);

    if (staleTail !== null) stale.push(staleTail);

    if (staleTailQuiet !== null) staleQuiet.push(staleTailQuiet);

    if (trial.statsAfter300 !== null && trial.statsAfter1200 !== null)
      packets.push(trial.statsAfter1200.packetsReceived - trial.statsAfter300.packetsReceived);

    if (!chain) return;
    const nextId = nextTrial?.outputId ?? `${shape.name}-${index + 1}`;
    const nextFreq = trial.freq === 700 ? 1300 : 700;
    const nextOnset = firstOn(events, "raw", nextFreq, at);

    if (staleTail !== null && nextOnset !== null) nextAfterStale.push(nextOnset - (at + staleTail));

    if (!shape.mute) return;
    const muted = dump.localEvents.find((e) => e.kind === "muted" && e.outputId === trial.outputId);
    const unmuted = dump.localEvents.find((e) => e.kind === "unmuted" && e.outputId === nextId);

    if (muted !== undefined) muteAfterCancel.push(muted.at - at);

    if (unmuted === undefined) return;
    leak.push(onTime(events, "player", trial.freq, 0, unmuted.at, until));

    if (staleTail !== null) staleAfterUnmute.push(Math.max(0, at + staleTail - unmuted.at));
  });

  return {
    ...shape,
    cancels: trials.length,
    missing,
    unfinished,
    heardTailMs: summary(heard),
    heardTailMinus30dBMs: summary(heardQuiet),
    staleQueueDepthMs: sfu ? summary(stale) : null,
    staleQueueDepthMinus30dBMs: sfu ? summary(staleQuiet) : null,
    packetsReceivedIn900msGap: sfu && !chain ? summary(packets) : null,
    nextOnsetAfterStaleEndMs: chain ? summary(nextAfterStale) : null,
    muteAfterCancelMs: shape.mute ? summary(muteAfterCancel) : null,
    staleLeakedAfterUnmuteMs: shape.mute ? summary(leak) : null,
    staleStillArrivingAtUnmuteMs: shape.mute ? summary(staleAfterUnmute) : null,
    firstAudioMs: summary(firstAudio),
    heardTailsMs: heard.map((value) => Math.round(value)),
  };
}

/** The receiver's mean jitter-buffer delay and target over a series, from `inbound-rtp`. */
export function jitterBuffer(before: InboundStats | null, after: InboundStats | null) {
  if (before === null || after === null) return null;
  const emitted = after.jitterBufferEmittedCount - before.jitterBufferEmittedCount;

  if (emitted <= 0) return null;
  const perSample = (total: number) => Math.round((total / emitted) * 10_000) / 10;

  return {
    meanJitterBufferDelayMs: perSample(after.jitterBufferDelay - before.jitterBufferDelay),
    meanJitterBufferTargetDelayMs: perSample(
      after.jitterBufferTargetDelay - before.jitterBufferTargetDelay,
    ),
  };
}
