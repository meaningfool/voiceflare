import { Option, Schema } from "effect";
import type { RuntimeEndingStrategy } from "../../worker/shared/contracts/runtimeEnding.ts";

/** The interruption the Run's Start set: `interruption` in the Runtime Start contract. */
type BrowserInterruption = "allowed" | "not_allowed";

/**
 * How the session's media ends (`beginEnding`), as Runtime's `runtime.ending` names it in
 * `strategy`. A hard stop stops capture and playback at once; a participant's Stop is always one.
 * A graceful agent completion stops capture at once and lets the agent's output finish playing:
 * once it settled, `onPlaybackSettled` tells the client, which then releases the call.
 */
export type BrowserEndingStrategy = RuntimeEndingStrategy;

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

/** The call's `oai-events` data channel, on which OpenAI sends its own events. */
type ConversationDataChannel = {
  readonly readyState: RTCDataChannelState;
  addEventListener(
    type: "open" | "message" | "closing" | "close",
    listener: (event: Event) => void,
    options: AddEventListenerOptions,
  ): void;
};

/** The WebRTC connection that carries the call's audio and its data channel. */
type ConversationPeer = {
  addEventListener(
    type: "track",
    listener: (event: Readonly<{ streams: readonly MediaStream[] }>) => void,
    options: AddEventListenerOptions,
  ): void;
  createDataChannel(label: string): ConversationDataChannel;
  addTrack(track: MicrophoneTrack, stream: MicrophoneStream): unknown;
  createOffer(): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  close(): void;
};

/**
 * The browser's microphone and WebRTC, which a session asks for its call: the page's own unless
 * its caller gives others, as a test does.
 */
export type BrowserMediaPorts = Readonly<{
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MicrophoneStream>;
  createPeerConnection: () => ConversationPeer;
}>;

/** The page's own microphone and WebRTC. */
const browserMediaPorts: BrowserMediaPorts = {
  async getUserMedia(constraints) {
    if (navigator.mediaDevices?.getUserMedia === undefined)
      throw new Error("microphone_unavailable");

    return await navigator.mediaDevices.getUserMedia(constraints);
  },
  createPeerConnection: () => new RTCPeerConnection(),
};

type ConversationMedia = Readonly<{
  peer: ConversationPeer;
  stream: MicrophoneStream;
  remoteAudio: HTMLAudioElement;
  dataChannel: ConversationDataChannel;
  offerSdp: string;
}>;

/**
 * What an OpenAI event means for the interviewer's output, on either of its two routes. It reads
 * the event's type alone: OpenAI can create and cancel a second reply while the first one's audio
 * plays, and a reply's text keeps arriving after its audio is cut, so only the output audio
 * buffer's own events say whether audio plays.
 */
type OutputSignal =
  | "reply_started"
  | "output_started"
  | "audio_started"
  | "reply_done"
  | "audio_done";

function outputSignal(eventType: string | null): OutputSignal | null {
  switch (eventType) {
    case "response.created":
      return "reply_started";
    case "response.output_item.added":
    case "response.content_part.added":
    case "response.output_audio.delta":
    case "response.output_audio_transcript.delta":
    case "response.audio.delta":
    case "response.audio_transcript.delta":
      return "output_started";
    case "output_audio_buffer.started":
      return "audio_started";
    case "response.done":
      return "reply_done";
    case "output_audio_buffer.stopped":
    case "output_audio_buffer.cleared":
      return "audio_done";
    case null:
    default:
      return null;
  }
}

// OpenAI Realtime server events on the call's oai-events data channel. OpenAI adds event fields
// independently; the session reads only the native event name, and ignores any other message.
const decodeDataChannelEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

function readDataChannelEventType(event: Event): string | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;

  return Option.getOrNull(Option.map(decodeDataChannelEvent(event.data), ({ type }) => type));
}

type SessionOptions = Readonly<{
  /**
   * The interruption the Run's Start set. Allowed keeps the microphone on while the interviewer
   * speaks, once live. Not allowed, the default, switches it off then, as a noise measure only:
   * Runtime ignores speech that still reaches the provider.
   */
  interruption?: BrowserInterruption;
  /** The microphone and WebRTC the call uses: the page's own when none is given. */
  devices?: BrowserMediaPorts | undefined;
  onStage?: (stage: string) => void;
  onReady?: () => void;
  /**
   * A graceful ending's playback settled: the agent's output finished playing, by the relayed
   * events. Called once, and never for a hard stop, whose playback stops at once.
   */
  onPlaybackSettled?: () => void;
  onDisposed?: () => void;
}>;

/** Owns one native audio connection. Application transport and recovery outlive it. */
export class BrowserConversationSession {
  private media: ConversationMedia | null = null;
  private stream: MicrophoneStream | null = null;
  private peer: ConversationPeer | null = null;
  private remoteAudio: HTMLAudioElement | null = null;
  private readonly options: SessionOptions;
  private readonly devices: BrowserMediaPorts;
  private readonly lifetime = new AbortController();
  private readonly readiness = new AbortController();
  private setup: Promise<ConversationMedia> | null = null;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private readinessTimer: ReturnType<typeof setTimeout> | null = null;
  private readinessDeadline: ReturnType<typeof setTimeout> | null = null;
  private readyTransport: ((signal: AbortSignal) => Promise<boolean>) | null = null;
  private observationDisposers = new Set<() => void>();
  private answerApplied = false;
  private readinessStarted = false;
  private startupPermitted = false;
  private liveNotified = false;
  /** How the session is ending, once it is: a hard stop overrides a graceful completion. */
  private ending: BrowserEndingStrategy | null = null;
  private playbackContained = false;
  private microphoneStopped = false;
  private outputBufferActive = false;
  /** Whether the relayed events showed the interviewer's output finish playing, at least once. */
  private settlementObserved = false;
  /** Whether `onPlaybackSettled` was called: a graceful ending's playback settles once. */
  private settlementNotified = false;
  /** Whether the relayed events last showed interviewer output, which keeps the microphone off. */
  private relayedOutputActive = false;
  /**
   * The reply OpenAI's data channel announced, until that channel shows it finished: it keeps the
   * microphone off before its relayed events arrive. Null when none, and always when interruptible.
   */
  private directReply: { audio: boolean } | null = null;

  constructor(options: SessionOptions = {}) {
    this.options = options;
    this.devices = options.devices ?? browserMediaPorts;
  }

  get disposed(): boolean {
    return this.lifetime.signal.aborted;
  }

  get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  get nativeReady(): boolean {
    return (
      !this.disposed &&
      this.answerApplied &&
      this.media !== null &&
      this.media.remoteAudio.srcObject !== null &&
      this.media.dataChannel.readyState === "open"
    );
  }

  get liveReady(): boolean {
    return this.nativeReady && this.startupPermitted && this.ending === null;
  }

  /**
   * Whether the interviewer's output has finished playing, by the relayed events: one finished,
   * and none started since.
   */
  get playbackSettled(): boolean {
    return this.settlementObserved && !this.relayedOutputActive;
  }

  /** Whether the participant may speak over the interviewer: the microphone stays on. */
  private get interruptible(): boolean {
    return this.options.interruption === "allowed";
  }

  get mediaPresent(): boolean {
    return (
      !this.disposed &&
      (this.media?.stream.getAudioTracks().some((track) => track.readyState !== "ended") ?? false)
    );
  }

  prepare(): Promise<ConversationMedia> {
    this.setup ??= this.prepareMedia();

    return this.setup;
  }

  private assertActive(): void {
    if (this.disposed) throw new DOMException("Participation disposed", "AbortError");
  }

  /** Whether the session may still yield an offer: not disposed, ending, or without microphone. */
  private assertPreparing(): void {
    this.assertActive();

    if (this.microphoneStopped || this.ending !== null)
      throw new DOMException("Participation ending", "AbortError");
  }

  private async prepareMedia(): Promise<ConversationMedia> {
    this.assertActive();

    const stream = await this.devices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });

    // The session was disposed, began ending or stopped its microphone while permission was
    // pending: the stream is released at once, and no offer is made with it.
    if (this.disposed || this.microphoneStopped || this.ending !== null) {
      for (const track of stream.getTracks()) track.stop();
      this.assertPreparing();
    }

    this.stream = stream;

    try {
      this.options.onStage?.("microphoneReady");
      this.assertActive();

      for (const track of stream.getAudioTracks()) track.enabled = false;
      const peer = this.devices.createPeerConnection();
      this.peer = peer;
      const remoteAudio = document.createElement("audio");
      this.remoteAudio = remoteAudio;
      remoteAudio.autoplay = true;
      remoteAudio.hidden = true;
      document.body.append(remoteAudio);
      const dataChannel = peer.createDataChannel("oai-events");
      this.media = { peer, stream, remoteAudio, dataChannel, offerSdp: "" };
      peer.addEventListener(
        "track",
        (event) => {
          if (this.disposed || this.playbackContained) return;
          const [remoteStream] = event.streams;

          if (remoteStream !== undefined) remoteAudio.srcObject = remoteStream;
          this.coordinateReadiness();
        },
        { signal: this.lifetime.signal },
      );
      dataChannel.addEventListener("open", () => this.coordinateReadiness(), {
        signal: this.lifetime.signal,
      });
      dataChannel.addEventListener(
        "message",
        (event) => this.observeDataChannelEvent(readDataChannelEventType(event)),
        { signal: this.lifetime.signal },
      );

      for (const name of ["closing", "close"] as const) {
        dataChannel.addEventListener(name, () => this.cancelReadiness(), {
          signal: this.lifetime.signal,
        });
      }

      for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
      const offer = await peer.createOffer();
      this.assertActive();
      await peer.setLocalDescription(offer);
      this.assertActive();

      if (typeof offer.sdp !== "string") throw new Error("missing_offer");
      this.assertPreparing();
      this.media = { peer, stream, remoteAudio, dataChannel, offerSdp: offer.sdp };
      this.options.onStage?.("connectionInputReady");

      return this.media;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  async applyAnswer(sdp: string): Promise<void> {
    this.assertActive();

    if (this.media === null) throw new Error("media_not_prepared");
    await this.media.peer.setRemoteDescription({ type: "answer", sdp });
    this.assertActive();
    this.answerApplied = true;
    this.options.onStage?.("connectionReplyApplied");
    this.coordinateReadiness();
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

  private coordinateReadiness(): void {
    if (!this.nativeReady || this.ending !== null) return;

    if (this.liveReady && !this.liveNotified) {
      this.liveNotified = true;
      // Interviewer audio can play before its provider events arrive, so Live
      // alone never opens the microphone: the opening's playback settling does,
      // unless the participant may interrupt the interviewer.
      this.setMicrophoneEnabled(
        this.interruptible ||
          (this.settlementObserved && !this.outputBufferActive && this.directReply === null),
      );
      this.options.onReady?.();
    }

    if (this.readyTransport === null || this.readinessStarted || this.readiness.signal.aborted)
      return;
    this.readinessStarted = true;
    this.readinessDeadline = setTimeout(() => this.cancelReadiness(), 15_000);

    const send = async (): Promise<void> => {
      if (!this.nativeReady || this.readiness.signal.aborted) return;

      try {
        if (
          await this.readyTransport?.(
            AbortSignal.any([this.readiness.signal, AbortSignal.timeout(2_000)]),
          )
        ) {
          this.cancelReadiness();

          return;
        }
      } catch {
        // Retry only inside this connection's original readiness bound.
      }

      if (!this.readiness.signal.aborted) this.readinessTimer = setTimeout(() => void send(), 500);
    };

    void send();
  }

  private cancelReadiness(): void {
    this.readiness.abort();

    if (this.readinessTimer !== null) clearTimeout(this.readinessTimer);

    if (this.readinessDeadline !== null) clearTimeout(this.readinessDeadline);
    this.readinessTimer = null;
    this.readinessDeadline = null;
  }

  /** A transport subscription belongs to participation, never to recovery. */
  retainObservation(dispose: () => void): void {
    if (this.disposed) dispose();
    else this.observationDisposers.add(dispose);
  }

  /** While the interviewer speaks: off, unless the participant may interrupt. */
  private silenceMicrophoneForOutput(): void {
    if (!this.interruptible) this.setMicrophoneEnabled(false);
  }

  private setMicrophoneEnabled(enabled: boolean): void {
    if (this.disposed || this.microphoneStopped || this.media === null) return;

    for (const track of this.media.stream.getAudioTracks()) track.enabled = enabled;
  }

  stopMicrophone(): void {
    if (this.microphoneStopped) return;
    this.microphoneStopped = true;

    for (const track of this.stream?.getAudioTracks() ?? []) {
      track.enabled = false;
      track.stop();
    }
  }

  stopPlayback(): void {
    this.playbackContained = true;
    const audio = this.remoteAudio;

    if (audio === null) return;
    audio.muted = true;
    audio.pause();
    audio.srcObject = null;
    audio.remove();
  }

  /**
   * Runtime's Ending, or the participant's Stop: capture stops at once. A hard stop stops playback
   * at once too, even during a graceful ending; a graceful completion lets the agent's output
   * finish playing, and calls `onPlaybackSettled` once it settled, at once when nothing plays.
   * The cleanup bound releases the call if the client does not.
   */
  beginEnding(strategy: BrowserEndingStrategy): void {
    if (this.disposed || this.ending === "hard_stop" || this.ending === strategy) return;

    if (this.ending === null) {
      this.cancelReadiness();
      this.stopMicrophone();
      this.scheduleCleanup();
    }

    this.ending = strategy;

    if (strategy === "hard_stop") this.stopPlayback();
    else if (this.playbackSettled) this.notifyPlaybackSettled();
  }

  scheduleCleanup(): void {
    if (this.disposed || this.cleanupTimer !== null) return;
    this.cleanupTimer = setTimeout(() => this.dispose(), 25_000);
  }

  /**
   * The app decodes the relayed provider ingress into the native event name once. The relayed
   * events decide when the microphone comes back on, and switch it off when the data channel
   * delivers nothing.
   */
  observeOpenAiEvent(eventType: string | null): void {
    if (this.disposed || this.playbackContained || this.media === null) return;

    switch (outputSignal(eventType)) {
      case "reply_started":
      case "output_started":
        this.silenceForRelayedOutput();
        break;
      case "audio_started":
        this.outputBufferActive = true;
        this.silenceForRelayedOutput();
        break;
      case "reply_done":
        if (this.outputBufferActive) return;
        this.settlePlayback();
        break;
      case "audio_done":
        this.outputBufferActive = false;
        this.settlePlayback();
        break;
      case null:
      default:
        break;
    }
  }

  private silenceForRelayedOutput(): void {
    this.relayedOutputActive = true;
    this.silenceMicrophoneForOutput();
  }

  /**
   * OpenAI's own events on the call's data channel reach the browser before their relay through
   * Runtime and the application (#1226), so a reply's start there switches the microphone off at
   * once. The same channel's end of that reply releases only its own hold: a start that arrives
   * after its relayed end cannot keep the microphone off.
   */
  private observeDataChannelEvent(eventType: string | null): void {
    if (this.disposed || this.playbackContained || this.media === null || this.interruptible)
      return;

    switch (outputSignal(eventType)) {
      case "reply_started":
        // A reply created while another one's audio plays keeps that audio's hold.
        this.directReply = { audio: this.directReply?.audio ?? false };
        this.silenceMicrophoneForOutput();
        break;
      case "audio_started":
        if (this.directReply !== null) this.directReply.audio = true;
        break;
      case "reply_done":
        if (this.directReply?.audio === false) this.releaseDirectReply();
        break;
      case "audio_done":
        this.releaseDirectReply();
        break;
      case "output_started":
      case null:
      default:
        break;
    }
  }

  private releaseDirectReply(): void {
    if (this.directReply === null) return;
    this.directReply = null;

    if (this.settlementObserved && !this.relayedOutputActive)
      this.setMicrophoneEnabled(this.liveReady);
  }

  private settlePlayback(): void {
    this.settlementObserved = true;
    this.relayedOutputActive = false;
    this.setMicrophoneEnabled(this.liveReady && this.directReply === null);

    if (this.ending === "graceful_agent_completion") this.notifyPlaybackSettled();
  }

  private notifyPlaybackSettled(): void {
    if (this.settlementNotified) return;
    this.settlementNotified = true;
    this.options.onPlaybackSettled?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.lifetime.abort();
    this.cancelReadiness();

    if (this.cleanupTimer !== null) clearTimeout(this.cleanupTimer);
    this.cleanupTimer = null;
    this.stopMicrophone();

    for (const track of this.stream?.getTracks() ?? []) {
      if (track.readyState !== "ended") track.stop();
    }

    this.stopPlayback();
    this.peer?.close();

    for (const dispose of this.observationDisposers) dispose();
    this.observationDisposers.clear();
    this.options.onDisposed?.();
  }
}
