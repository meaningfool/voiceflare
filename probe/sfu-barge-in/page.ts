/**
 * Throwaway probe for #136: the receiving page, run in Playwright's Chromium on the runner.
 *
 * It hears the agent either over `ws-media-v1` (the baseline: 24 kHz PCM frames scheduled back to
 * back from 60 ms ahead, stopped at once on `output.cancelled`, as the Lab's `wsMediaSession.ts`
 * plays them) or over WebRTC from the Realtime SFU. Each path feeds tone taps (`tapWorklet.ts`):
 *
 * - `player`: what the participant hears. On WebRTC it is a clone of the remote track, which the
 *   page mutes (`enabled = false`) for Strategy C and for the Stop check.
 * - `raw` (WebRTC only): another clone that is never muted: what arrives, stale audio included.
 *
 * Every crossing is stamped on the runner's wall clock (`performance.timeOrigin + now`), through
 * the context's output timestamp, so it is when the sample is played out, and compared in
 * `run.ts` with the object's `Date.now()` on the same machine.
 */
import { Option, Schema } from "effect";
import type {
  ClockSample,
  Command,
  IceSummary,
  InboundStats,
  LocalEvent,
  Mark,
  ProbeApi,
  SeriesConfig,
  SessionDescription,
  StopSample,
  ToneEvent,
  Trial,
} from "./probeApi.ts";

/** The tone tap's bundled source, which `run.ts` defines at build time. */
declare const WORKLET_SOURCE: string;

const MarkSchema = Schema.Struct({
  type: Schema.String,
  outputId: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.Finite),
  state: Schema.optionalKey(Schema.String),
  playedMs: Schema.optionalKey(Schema.Finite),
});
const decodeMark = Schema.decodeUnknownOption(Schema.fromJsonString(MarkSchema));
const decodeClock = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Finite })),
);
const decodeTap = Schema.decodeUnknownOption(
  Schema.Struct({
    freq: Schema.Finite,
    level: Schema.Finite,
    on: Schema.Boolean,
    at: Schema.Finite,
  }),
);
const decodeInbound = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("inbound-rtp"),
    kind: Schema.Literal("audio"),
    packetsReceived: Schema.optionalKey(Schema.Finite),
    jitterBufferDelay: Schema.optionalKey(Schema.Finite),
    jitterBufferEmittedCount: Schema.optionalKey(Schema.Finite),
    jitterBufferTargetDelay: Schema.optionalKey(Schema.Finite),
    concealedSamples: Schema.optionalKey(Schema.Finite),
    silentConcealedSamples: Schema.optionalKey(Schema.Finite),
    totalSamplesReceived: Schema.optionalKey(Schema.Finite),
  }),
);
const decodeTransport = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("transport"),
    selectedCandidatePairId: Schema.optionalKey(Schema.String),
  }),
);
const decodePair = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("candidate-pair"),
    id: Schema.String,
    localCandidateId: Schema.String,
    remoteCandidateId: Schema.String,
    currentRoundTripTime: Schema.optionalKey(Schema.Finite),
  }),
);
const decodeCandidate = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literals(["local-candidate", "remote-candidate"]),
    id: Schema.String,
    candidateType: Schema.optionalKey(Schema.String),
    protocol: Schema.optionalKey(Schema.String),
  }),
);

const toneEvents: ToneEvent[] = [];
const marks: Mark[] = [];
const localEvents: LocalEvent[] = [];
let context: AudioContext | null = null;
let control: WebSocket | null = null;
let media: WebSocket | null = null;
let peer: RTCPeerConnection | null = null;
let playerTrack: MediaStreamTrack | null = null;
let muteOnCancel = false;
/** The context's latest output timestamp, to stamp the audio clock on the wall clock. */
let outputStamp = { contextTime: 0, performanceTime: 0 };

const wallNow = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function wallOf(contextTime: number): number {
  return (
    performance.timeOrigin +
    outputStamp.performanceTime +
    (contextTime - outputStamp.contextTime) * 1000
  );
}

function tap(name: "player" | "raw", source: AudioNode): void {
  if (context === null) throw new Error("no_context");
  const node = new AudioWorkletNode(context, "tone-tap", {
    numberOfInputs: 1,
    numberOfOutputs: 0,
  });
  node.port.addEventListener("message", (event) => {
    const crossing = Option.getOrNull(decodeTap(event.data));

    if (crossing !== null) toneEvents.push({ ...crossing, tap: name, at: wallOf(crossing.at) });
  });
  node.port.start();
  source.connect(node);
}

function onMarkText(text: string): Mark | null {
  const decoded = Option.getOrNull(decodeMark(text));

  if (decoded === null) return null;
  const mark: Mark = { ...decoded, recvAt: wallNow() };
  marks.push(mark);

  if (!muteOnCancel || playerTrack === null) return mark;

  if (mark.type === "output.cancelled") {
    playerTrack.enabled = false;
    localEvents.push({ kind: "muted", at: wallNow(), outputId: mark.outputId ?? "" });
  } else if (mark.type === "output.started") {
    playerTrack.enabled = true;
    localEvents.push({ kind: "unmuted", at: wallNow(), outputId: mark.outputId ?? "" });
  }

  return mark;
}

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => reject(new Error("socket_failed")), { once: true });
  });
}

function send(command: Command): void {
  control?.send(JSON.stringify(command));
}

async function init(controlUrl: string): Promise<void> {
  context = new AudioContext({ sampleRate: 48_000 });
  const worklet = new Blob([WORKLET_SOURCE], { type: "text/javascript" });
  await context.audioWorklet.addModule(URL.createObjectURL(worklet));
  await context.resume();
  const audio = context;
  setInterval(() => {
    const stamp = audio.getOutputTimestamp();
    outputStamp = {
      contextTime: stamp.contextTime ?? 0,
      performanceTime: stamp.performanceTime ?? 0,
    };
  }, 20);
  control = await openSocket(controlUrl);
  control.addEventListener("message", (event) => {
    if (typeof event.data === "string") onMarkText(event.data);
  });
}

/** Round trips to the object over the runner's loopback: the object's clock against the page's. */
async function clockSync(clockUrl: string): Promise<ClockSample[]> {
  const socket = await openSocket(clockUrl);
  const samples: ClockSample[] = [];

  for (let index = 0; index < 20; index += 1) {
    const sent = wallNow();
    const reply = await new Promise<number | null>((resolve) => {
      socket.addEventListener(
        "message",
        (event) => resolve(Option.getOrNull(decodeClock(event.data))?.at ?? null),
        { once: true },
      );
      socket.send(String(sent));
    });
    const received = wallNow();

    if (reply !== null)
      samples.push({ rttMs: received - sent, offsetMs: reply - (sent + received) / 2 });
    await sleep(50);
  }
  socket.close();

  return samples;
}

/** The baseline: the page's end of `ws-media-v1`, as the Lab plays it. */
async function startWsMedia(mediaUrl: string): Promise<void> {
  if (context === null) throw new Error("no_context");
  const audio = context;
  const player = audio.createGain();
  player.connect(audio.destination);
  tap("player", player);
  let current: { outputId: string; endsAt: number; sources: AudioBufferSourceNode[] } | null = null;
  media = await openSocket(mediaUrl);
  media.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) {
      if (current === null) return;
      const view = new DataView(event.data);
      const samples = new Float32Array(event.data.byteLength / 2);

      for (let index = 0; index < samples.length; index += 1)
        samples[index] = view.getInt16(index * 2, true) / 32_768;
      const buffer = audio.createBuffer(1, samples.length, 24_000);
      buffer.copyToChannel(samples, 0);
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(player);
      const at = Math.max(current.endsAt, audio.currentTime);
      source.start(at);
      current.endsAt = at + buffer.duration;
      current.sources.push(source);

      return;
    }

    if (typeof event.data !== "string") return;
    const mark = onMarkText(event.data);

    if (mark?.type === "output.started") {
      for (const source of current?.sources ?? []) source.stop();
      current = { outputId: mark.outputId ?? "", endsAt: audio.currentTime + 0.06, sources: [] };
    } else if (mark?.type === "output.cancelled" && current?.outputId === mark.outputId) {
      for (const source of current?.sources ?? []) source.stop();
      current = null;
    }
  });
}

function stopWsMedia(): void {
  media?.close();
  media = null;
}

function prepareSfu(): void {
  if (context === null) throw new Error("no_context");
  const audio = context;
  peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] });
  peer.addEventListener("track", (event) => {
    const track = event.track;
    // Chromium feeds a remote track to Web Audio only while a media element plays it.
    const element = document.createElement("audio");
    element.muted = true;
    element.autoplay = true;
    element.srcObject = new MediaStream([track]);
    document.body.append(element);
    void element.play().catch(() => undefined);
    const raw = track.clone();
    playerTrack = track.clone();
    tap("raw", audio.createMediaStreamSource(new MediaStream([raw])));
    tap("player", audio.createMediaStreamSource(new MediaStream([playerTrack])));
    localEvents.push({ kind: "track", at: wallNow() });
  });
}

async function acceptOffer(offer: SessionDescription): Promise<SessionDescription> {
  if (peer === null) throw new Error("no_peer");
  const pc = peer;
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  await new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") resolve();
    });
    setTimeout(resolve, 5_000);
  });
  const local = pc.localDescription;

  if (local?.type !== "answer") throw new Error("no_local_answer");

  return { type: "answer", sdp: local.sdp };
}

async function waitConnected(timeoutMs: number): Promise<string> {
  const pc = peer;

  if (pc === null) return "no_peer";
  const deadline = wallNow() + timeoutMs;

  while (wallNow() < deadline) {
    if (pc.connectionState === "connected" && playerTrack !== null) return "connected";

    if (pc.connectionState === "failed") return "failed";
    await sleep(100);
  }

  return `timeout:${pc.connectionState}:${pc.iceConnectionState}`;
}

async function inboundStats(): Promise<InboundStats | null> {
  if (peer === null) return null;
  const report = await peer.getStats();

  for (const entry of report.values()) {
    const inbound = Option.getOrNull(decodeInbound(entry));

    if (inbound !== null)
      return {
        packetsReceived: inbound.packetsReceived ?? 0,
        jitterBufferDelay: inbound.jitterBufferDelay ?? 0,
        jitterBufferEmittedCount: inbound.jitterBufferEmittedCount ?? 0,
        jitterBufferTargetDelay: inbound.jitterBufferTargetDelay ?? 0,
        concealedSamples: inbound.concealedSamples ?? 0,
        silentConcealedSamples: inbound.silentConcealedSamples ?? 0,
        totalSamplesReceived: inbound.totalSamplesReceived ?? 0,
      };
  }

  return null;
}

/** The selected ICE pair's kinds and round trip: no address. */
async function iceSummary(): Promise<IceSummary | null> {
  if (peer === null) return null;
  const entries = [...(await peer.getStats()).values()];
  const transport = entries
    .map((entry) => Option.getOrNull(decodeTransport(entry)))
    .find((entry) => entry !== null);
  const pair = entries
    .map((entry) => Option.getOrNull(decodePair(entry)))
    .find((entry) => entry?.id === transport?.selectedCandidatePairId);
  const candidates = entries
    .map((entry) => Option.getOrNull(decodeCandidate(entry)))
    .filter((entry) => entry !== null);
  const local = candidates.find((entry) => entry.id === pair?.localCandidateId);
  const remote = candidates.find((entry) => entry.id === pair?.remoteCandidateId);

  return {
    localCandidateType: local?.candidateType ?? null,
    localProtocol: local?.protocol ?? null,
    remoteCandidateType: remote?.candidateType ?? null,
    currentRoundTripTimeMs:
      pair?.currentRoundTripTime === undefined ? null : pair.currentRoundTripTime * 1000,
  };
}

function toneOn(tapName: "player" | "raw", freq: number): boolean {
  for (let index = toneEvents.length - 1; index >= 0; index -= 1) {
    const event = toneEvents[index];

    if (event?.tap === tapName && event.freq === freq && event.level === 0) return event.on;
  }

  return false;
}

async function waitOnset(
  tapName: "player" | "raw",
  freq: number,
  timeoutMs: number,
): Promise<number | null> {
  const deadline = wallNow() + timeoutMs;

  while (wallNow() < deadline) {
    if (toneOn(tapName, freq)) return wallNow();
    await sleep(5);
  }

  return null;
}

const freqOf = (index: number) => (index % 2 === 0 ? 700 : 1300);
const durationMs = 2_500;

function newTrial(name: string, index: number): Trial {
  return {
    outputId: `${name}-${index}`,
    freq: freqOf(index),
    sentStartAt: wallNow(),
    onsetAt: null,
    sentCancelAt: null,
    statsAfter300: null,
    statsAfter1200: null,
  };
}

async function runSeries(config: SeriesConfig): Promise<Trial[]> {
  const onsetTap = config.transport === "sfu" ? "raw" : "player";
  const trials: Trial[] = [];
  muteOnCancel = config.mute;

  if (config.mode === "pause") {
    for (let index = 0; index < config.trials; index += 1) {
      const trial = newTrial(config.name, index);
      trials.push(trial);
      send({ cmd: "start", outputId: trial.outputId, freq: trial.freq, durationMs });
      trial.onsetAt = await waitOnset(onsetTap, trial.freq, 5_000);
      await sleep(400 + Math.random() * 500);
      trial.sentCancelAt = wallNow();
      send({ cmd: "cancel", outputId: trial.outputId, next: null });
      await sleep(300);
      trial.statsAfter300 = await inboundStats();
      await sleep(900);
      trial.statsAfter1200 = await inboundStats();
      await sleep(300);
    }
  } else {
    let trial = newTrial(config.name, 0);
    send({ cmd: "start", outputId: trial.outputId, freq: trial.freq, durationMs });
    trial.onsetAt = await waitOnset(onsetTap, trial.freq, 5_000);

    for (let index = 0; index < config.trials; index += 1) {
      await sleep(400 + Math.random() * 500);
      const next = newTrial(config.name, index + 1);
      trial.sentCancelAt = wallNow();
      trials.push(trial);
      send({
        cmd: "cancel",
        outputId: trial.outputId,
        next: { outputId: next.outputId, freq: next.freq, durationMs, gapMs: config.gapMs },
      });
      next.onsetAt = await waitOnset(onsetTap, next.freq, 5_000);
      trial = next;
    }
    // The last output plays out uncancelled.
    await sleep(durationMs + 1_000);
  }
  muteOnCancel = false;

  if (playerTrack !== null) playerTrack.enabled = true;

  return trials;
}

/** Stop: the page mutes the remote track mid-output; how fast does the player go quiet? */
async function stopCheck(trials: number): Promise<StopSample[]> {
  const out: StopSample[] = [];

  for (let index = 0; index < trials; index += 1) {
    const outputId = `stop-${index}`;
    const freq = freqOf(index);
    send({ cmd: "start", outputId, freq, durationMs });
    await waitOnset("raw", freq, 5_000);
    await sleep(500);

    if (playerTrack === null) break;
    playerTrack.enabled = false;
    out.push({ outputId, freq, mutedAt: wallNow() });
    await sleep(600);
    send({ cmd: "cancel", outputId, next: null });
    await sleep(1_500);
    playerTrack.enabled = true;
    await sleep(300);
  }

  return out;
}

function closeAll(): void {
  peer?.close();
  control?.close();
  media?.close();
}

const api: ProbeApi = {
  init,
  clockSync,
  startWsMedia,
  stopWsMedia,
  prepareSfu,
  acceptOffer,
  waitConnected,
  inboundStats,
  iceSummary,
  runSeries,
  stopCheck,
  send,
  closeAll,
  dump: () => ({ toneEvents, marks, localEvents }),
};
window.probe = api;
