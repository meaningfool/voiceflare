/**
 * The page's end of a `ws-media-v1` Run (`worker/shared/contracts/wsMedia.ts`), neutral: no
 * provider's name appears here, so every execution whose audio travels through the Run's object
 * uses it.
 *
 * - Capture: the microphone, with echo cancellation, through an `AudioWorklet` that resamples it to
 *   16 kHz itself and cuts 20 ms frames of PCM16 LE (`captureWorklet.ts`), sent as binary frames
 *   for the whole live phase, in both interruption modes. A disabled track keeps sending silence.
 * - Playback: each output's 24 kHz PCM16 LE frames, between its `output.started` and its
 *   `output.ended` or `output.cancelled`, queued back to back into an `<audio>` element. A
 *   cancelled output stops at once, and its later frames are dropped. An output that ended plays
 *   its last frames out when the next one starts, its jitter tail included, and the next plays
 *   after it: a reply followed at once by the farewell is never cut short.
 * - Under `not_allowed` the microphone's track is off from each `output.started` until that output
 *   has drained from the page's playback: defence in depth only, since Runtime assumes speech
 *   leaks past it.
 * - The page reports an output played (`output.played`) as a diagnostic: Runtime's own estimate is
 *   what ends its waits.
 * - Ending follows the strategy: `graceful_agent_completion` lets what the page already received
 *   finish playing, then settles; `hard_stop`, the participant's Stop and an attachment that
 *   closes with no strategy known clear the playback and stop capture at once.
 * - Every timer, from an output's drain to the readiness retries and the cleanup after an Ending,
 *   runs on the session's clock (`BrowserClock`), the page's own unless the application gives
 *   another, and is cancelled when its output is cancelled, its readiness settles or the session
 *   is disposed.
 */
import { attachmentProtocols } from "../../worker/shared/contracts/runtimeConnection.ts";
import { outputPlayedText, readObjectControl } from "../../worker/shared/contracts/wsMedia.ts";
import type { RuntimeEndingStrategy } from "../../worker/shared/contracts/runtimeEnding.ts";
import { browserClock, withClockTimeout, type BrowserClock } from "./browserClock.ts";
import captureWorkletUrl from "./captureWorklet.ts?worker&url";
import { samplesOf } from "./pcm.ts";

type Interruption = "allowed" | "not_allowed";

/** The agent's audio rate: `ws-media-v1`'s output format. */
const playbackRateHz = 24_000;

/** How far ahead of now an output's first frame is scheduled, to absorb the network's jitter. */
const jitterSeconds = 0.06;

/** A microphone track: the session switches it on and off, and stops it. */
type MicrophoneTrack = {
  enabled: boolean;
  readonly readyState: MediaStreamTrackState;
  stop(): void;
};

/** The microphone's stream, as `getUserMedia` gives it. */
type MicrophoneStream = Readonly<{
  getAudioTracks(): readonly MicrophoneTrack[];
  getTracks(): readonly MicrophoneTrack[];
}>;

/** One stretch of the agent's audio, scheduled: how long it lasts, and how to stop it. */
type Scheduled = Readonly<{ seconds: number; stop: () => void }>;

/** The page's audio for one Run: its clock, the microphone's capture, and the playback. */
export type WsMediaAudio = Readonly<{
  /** The audio clock, in seconds. */
  now: () => number;
  /** Plays 24 kHz samples from `at`, on the audio clock. */
  play: (samples: Float32Array<ArrayBuffer>, at: number) => Scheduled;
  /** The playback leaves the page, at once. */
  remove: () => void;
  close: () => void;
}>;

/** The Run's media attachment, as far as the session uses its WebSocket. */
type MediaSocket = {
  binaryType: BinaryType;
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "error" | "close" | "message",
    listener: (event: Event) => void,
    options?: AddEventListenerOptions,
  ): void;
};

/** A WebSocket's `readyState` once it is open. */
const socketOpen = 1;

/** The browser's microphone, audio and WebSocket, which a session asks for: the page's own. */
export type WsMediaPorts = Readonly<{
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MicrophoneStream>;
  /** The audio graph for the stream: each 20 ms frame of its capture goes to `frame`. */
  openAudio: (stream: MicrophoneStream, frame: (pcm: ArrayBuffer) => void) => Promise<WsMediaAudio>;
  /** Opens a WebSocket to `url`, offering `protocols`. */
  openSocket: (url: string, protocols: readonly string[]) => MediaSocket;
}>;

/**
 * The page's own audio: one context, the capture worklet fed by the microphone, and the agent's
 * audio played into an `<audio>` element, which the page removes to silence it at once.
 */
async function pageAudio(
  stream: MediaStream,
  frame: (pcm: ArrayBuffer) => void,
): Promise<WsMediaAudio> {
  const context = new AudioContext();

  try {
    await context.audioWorklet.addModule(captureWorkletUrl);
    const capture = new AudioWorkletNode(context, "ws-media-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
    });
    capture.port.onmessage = (event: MessageEvent<ArrayBuffer>) => frame(event.data);
    context.createMediaStreamSource(stream).connect(capture);
    const destination = context.createMediaStreamDestination();
    const element = document.createElement("audio");
    element.autoplay = true;
    element.hidden = true;
    element.srcObject = destination.stream;
    document.body.append(element);
    await context.resume();

    return {
      now: () => context.currentTime,
      play(samples, at) {
        const buffer = context.createBuffer(1, samples.length, playbackRateHz);
        buffer.copyToChannel(samples, 0);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(destination);
        source.start(at);

        return {
          seconds: buffer.duration,
          stop: () => {
            try {
              source.stop();
              source.disconnect();
            } catch {
              // A source that already ended has nothing left to stop.
            }
          },
        };
      },
      remove() {
        element.muted = true;
        element.pause();
        element.srcObject = null;
        element.remove();
      },
      close: () => void context.close().catch(() => undefined),
    };
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
}

const pagePorts: WsMediaPorts = {
  async getUserMedia(constraints) {
    if (navigator.mediaDevices?.getUserMedia === undefined)
      throw new Error("microphone_unavailable");

    return await navigator.mediaDevices.getUserMedia(constraints);
  },
  openAudio: (stream, frame) =>
    stream instanceof MediaStream
      ? pageAudio(stream, frame)
      : Promise.reject(new Error("microphone_unavailable")),
  openSocket: (url, protocols) => new WebSocket(url, [...protocols]),
};

type SessionOptions = Readonly<{
  interruption?: Interruption;
  ports?: WsMediaPorts | undefined;
  /** The clock every timer of the session runs on: the page's own when none is given. */
  clock?: BrowserClock | undefined;
  onReady?: () => void;
  /** A graceful ending's playback settled: called once, never for a hard stop. */
  onPlaybackSettled?: () => void;
  onDisposed?: () => void;
}>;

/** One output the page plays. */
type Output = {
  readonly outputId: string;
  readonly scheduled: Scheduled[];
  /** When its last scheduled frame ends, on the context's clock. */
  endsAt: number;
  ended: boolean;
  /** Cancels the tick that reports it drained, once it is set. */
  cancelDrain: (() => void) | null;
};

/** Owns one Run's capture, playback and attachment. */
export class WsMediaSession {
  private readonly options: SessionOptions;
  private readonly ports: WsMediaPorts;
  private readonly clock: BrowserClock;
  private readonly lifetime = new AbortController();
  private readonly readiness = new AbortController();
  private stream: MicrophoneStream | null = null;
  private audio: WsMediaAudio | null = null;
  /** Whether the playback is still in the page. */
  private playing = false;
  private socket: MediaSocket | null = null;
  private setup: Promise<void> | null = null;
  private output: Output | null = null;
  /** Ended outputs a later one followed while their last frames still play here. */
  private readonly draining = new Set<Output>();
  private readyTransport: ((signal: AbortSignal) => Promise<boolean>) | null = null;
  private readinessStarted = false;
  private cancelReadinessRetry: (() => void) | null = null;
  private cancelReadinessDeadline: (() => void) | null = null;
  private cancelCleanup: (() => void) | null = null;
  private startupPermitted = false;
  private liveNotified = false;
  private ending: RuntimeEndingStrategy | null = null;
  private microphoneStopped = false;
  private settled = false;
  private observationDisposers = new Set<() => void>();

  constructor(options: SessionOptions = {}) {
    this.options = options;
    this.ports = options.ports ?? pagePorts;
    this.clock = options.clock ?? browserClock;
  }

  get disposed(): boolean {
    return this.lifetime.signal.aborted;
  }

  get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  private get attached(): boolean {
    return this.socket?.readyState === socketOpen;
  }

  get nativeReady(): boolean {
    return !this.disposed && this.audio !== null && this.attached;
  }

  get liveReady(): boolean {
    return this.nativeReady && this.startupPermitted && this.ending === null;
  }

  get mediaPresent(): boolean {
    return (
      !this.disposed &&
      (this.stream?.getAudioTracks().some((track) => track.readyState !== "ended") ?? false)
    );
  }

  private get interruptible(): boolean {
    return this.options.interruption === "allowed";
  }

  /** The microphone, the audio context, the capture worklet and the playback element. */
  prepare(): Promise<void> {
    this.setup ??= this.prepareMedia();

    return this.setup;
  }

  private assertActive(): void {
    if (this.disposed) throw new DOMException("Participation disposed", "AbortError");
  }

  private async prepareMedia(): Promise<void> {
    this.assertActive();
    const stream = await this.ports.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.stream = stream;

    if (this.disposed) {
      for (const track of stream.getTracks()) track.stop();
      this.assertActive();
    }

    try {
      // Off until the Run is live: frames before then are dropped anyway.
      this.setMicrophone(false);
      const audio = await this.ports.openAudio(stream, (frame) => this.sendFrame(frame));
      this.audio = audio;
      this.playing = true;
      this.assertActive();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /**
   * Opens the Run's media attachment with its attachment token, from the Start's answer, which the
   * socket offers as a subprotocol (`attachmentProtocols`), never in the URL; resolves once it is
   * open. Runtime refuses an attachment without the Run's token.
   */
  attach(url: string, attachmentToken: string): Promise<void> {
    this.assertActive();
    const socket = this.ports.openSocket(url, attachmentProtocols(attachmentToken));
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    return new Promise((resolve, reject) => {
      const options = { signal: this.lifetime.signal };
      socket.addEventListener(
        "open",
        () => {
          resolve();
          this.coordinateReadiness();
        },
        options,
      );
      socket.addEventListener("error", () => reject(new Error("media_attachment_failed")), options);
      socket.addEventListener("message", (event) => this.receive(event), options);
      socket.addEventListener(
        "close",
        () => {
          reject(new Error("media_attachment_closed"));
          // A close with no strategy known is a hard stop.
          if (this.ending !== "graceful_agent_completion") this.beginEnding("hard_stop");
        },
        options,
      );
    });
  }

  setMediaReadyTransport(send: (signal: AbortSignal) => Promise<boolean>): void {
    if (this.disposed) return;
    this.readyTransport = send;
    this.coordinateReadiness();
  }

  setStartupDisposition(disposition: "pending" | "succeeded" | "failed"): void {
    if (this.disposed) return;
    this.startupPermitted = disposition === "succeeded";

    if (disposition === "failed") this.dispose();
    else this.coordinateReadiness();
  }

  /** A transport subscription belongs to participation, never to recovery. */
  retainObservation(dispose: () => void): void {
    if (this.disposed) dispose();
    else this.observationDisposers.add(dispose);
  }

  private coordinateReadiness(): void {
    if (!this.nativeReady || this.ending !== null) return;

    if (this.liveReady && !this.liveNotified) {
      this.liveNotified = true;
      this.setMicrophone(this.interruptible || this.output === null);
      this.options.onReady?.();
    }

    if (this.readyTransport === null || this.readinessStarted || this.readiness.signal.aborted)
      return;
    this.readinessStarted = true;
    this.cancelReadinessDeadline = this.clock.after(15_000, () => this.cancelReadiness());

    const send = async (): Promise<void> => {
      if (!this.nativeReady || this.readiness.signal.aborted) return;

      try {
        const transport = this.readyTransport;

        if (
          transport !== null &&
          (await withClockTimeout(this.clock, 2_000, this.readiness.signal, transport))
        ) {
          this.cancelReadiness();

          return;
        }
      } catch {
        // Retry only inside this attachment's readiness bound.
      }

      if (!this.readiness.signal.aborted)
        this.cancelReadinessRetry = this.clock.after(500, () => void send());
    };

    void send();
  }

  private cancelReadiness(): void {
    this.readiness.abort();
    this.cancelReadinessRetry?.();
    this.cancelReadinessDeadline?.();
  }

  private sendFrame(frame: ArrayBuffer): void {
    if (this.disposed || this.microphoneStopped || !this.attached) return;

    try {
      this.socket?.send(frame);
    } catch {
      // A closed attachment takes nothing more.
    }
  }

  private receive(event: Event): void {
    if (this.disposed || !(event instanceof MessageEvent)) return;
    const data: unknown = event.data;

    if (data instanceof ArrayBuffer) return this.play(data);

    if (typeof data !== "string") return;
    const control = readObjectControl(data);

    if (control === null) return;

    switch (control.type) {
      case "output.started":
        return this.startOutput(control.outputId);
      case "output.ended":
        return this.endOutput(control.outputId);
      case "output.cancelled":
      case "output.failed":
        return this.cancelOutput(control.outputId);
      case "media.ending":
        return this.beginEnding(control.strategy);
    }
  }

  private startOutput(outputId: string): void {
    const previous = this.output;
    const now = this.audio?.now() ?? 0;
    let startsAt = now + jitterSeconds;

    // An ended output plays out what it has; one that never ended is cut short.
    if (previous?.ended === true) {
      this.draining.add(previous);
      startsAt = Math.max(startsAt, previous.endsAt);
    } else if (previous !== null) this.cancelOutput(previous.outputId);

    this.output = {
      outputId,
      scheduled: [],
      endsAt: startsAt,
      ended: false,
      cancelDrain: null,
    };
    this.settled = false;

    // Not allowed: the microphone is off while the agent's output plays here.
    if (!this.interruptible) this.setMicrophone(false);
  }

  private play(pcm: ArrayBuffer): void {
    const output = this.output;
    const audio = this.audio;

    if (output === null || audio === null || !this.playing) return;
    const samples = samplesOf(pcm);

    if (samples.length === 0) return;
    const startAt = Math.max(output.endsAt, audio.now());
    const scheduled = audio.play(samples, startAt);
    output.endsAt = startAt + scheduled.seconds;
    output.scheduled.push(scheduled);
  }

  private endOutput(outputId: string): void {
    const output = this.output;

    if (output?.outputId !== outputId) return;
    output.ended = true;
    this.whenDrained(output);
  }

  /** Once an ended output has played here: the page says so, and the microphone comes back. */
  private whenDrained(output: Output): void {
    const now = this.audio?.now() ?? 0;
    const leftMs = Math.max(0, (output.endsAt - now) * 1000);

    output.cancelDrain?.();
    output.cancelDrain = this.clock.after(leftMs, () => {
      if (this.draining.delete(output)) {
        this.sendControl(outputPlayedText(output.outputId));

        if (this.output === null && this.ending === "graceful_agent_completion")
          this.notifySettled();

        return;
      }

      if (this.output !== output) return;
      this.output = null;
      this.sendControl(outputPlayedText(output.outputId));
      this.settle();
    });
  }

  private cancelOutput(outputId: string): void {
    const drained = [...this.draining].find((output) => output.outputId === outputId);

    if (drained !== undefined) {
      this.silence(drained);
      this.draining.delete(drained);

      return;
    }

    const output = this.output;

    if (output?.outputId !== outputId) return;
    this.silence(output);
    this.output = null;
    this.settle();
  }

  private silence(output: Output): void {
    output.cancelDrain?.();

    for (const scheduled of output.scheduled) scheduled.stop();
  }

  /** Nothing plays any more: the microphone comes back, and a graceful ending settles. */
  private settle(): void {
    this.settled = true;
    this.setMicrophone(this.liveReady);

    if (this.ending === "graceful_agent_completion") this.notifySettled();
  }

  private notifySettled(): void {
    if (this.output !== null || this.draining.size > 0) return;
    this.options.onPlaybackSettled?.();
  }

  private sendControl(text: string): void {
    if (!this.attached) return;

    try {
      this.socket?.send(text);
    } catch {
      // A closed attachment takes nothing more.
    }
  }

  private setMicrophone(enabled: boolean): void {
    if (this.disposed || this.microphoneStopped) return;

    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = enabled;
  }

  stopMicrophone(): void {
    if (this.microphoneStopped) return;
    this.microphoneStopped = true;

    for (const track of this.stream?.getAudioTracks() ?? []) {
      track.enabled = false;
      track.stop();
    }
  }

  /** Silences the page at once: every scheduled frame stops, and the playback leaves the page. */
  stopPlayback(): void {
    if (this.output !== null) this.silence(this.output);
    this.output = null;

    for (const output of this.draining) this.silence(output);
    this.draining.clear();

    if (this.playing) {
      this.playing = false;
      this.audio?.remove();
    }
  }

  /**
   * Runtime's Ending, or the participant's Stop: capture stops at once. A hard stop stops playback
   * at once too; a graceful completion lets what the page received finish playing, and calls
   * `onPlaybackSettled` once it settled, at once when nothing plays.
   */
  beginEnding(strategy: RuntimeEndingStrategy): void {
    if (this.disposed || this.ending === "hard_stop" || this.ending === strategy) return;

    if (this.ending === null) {
      this.cancelReadiness();
      this.stopMicrophone();
      this.scheduleCleanup();
    }

    this.ending = strategy;

    if (strategy === "hard_stop") this.stopPlayback();
    else if (this.output === null || this.settled) this.notifySettled();
  }

  private scheduleCleanup(): void {
    if (this.disposed || this.cancelCleanup !== null) return;
    this.cancelCleanup = this.clock.after(25_000, () => this.dispose());
  }

  dispose(): void {
    if (this.disposed) return;
    this.lifetime.abort();
    this.cancelReadiness();
    this.cancelCleanup?.();
    this.stopMicrophone();

    for (const track of this.stream?.getTracks() ?? [])
      if (track.readyState !== "ended") track.stop();

    this.stopPlayback();

    try {
      this.socket?.close(1000, "participation_ended");
    } catch {
      // A socket that cannot close has nothing more to deliver.
    }

    this.audio?.close();

    for (const dispose of this.observationDisposers) dispose();
    this.observationDisposers.clear();
    this.options.onDisposed?.();
  }
}
