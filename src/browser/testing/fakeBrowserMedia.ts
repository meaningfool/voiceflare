import type { BrowserMediaPorts } from "../conversationSession";

type Peer = ReturnType<BrowserMediaPorts["createPeerConnection"]>;

type TrackListener = (event: Readonly<{ streams: readonly MediaStream[] }>) => void;

/** A promise and the function that settles it, for a step a test holds until it lets it go. */
export function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("Deferred promise not initialized");
  };

  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}

/** A microphone track as the browser gives it: live, and on, until the page stops it. */
class FakeTrack {
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  stop(): void {
    this.readyState = "ended";
  }
}

/** The microphone's stream, with its one audio track. */
export class FakeMicrophone {
  readonly track = new FakeTrack();
  getAudioTracks(): readonly FakeTrack[] {
    return [this.track];
  }
  getTracks(): readonly FakeTrack[] {
    return [this.track];
  }
}

/**
 * The WebRTC connection to OpenAI, at the call's edge: it keeps what the page gives it, answers its
 * offer, and lets the test deliver OpenAI's audio and move its connection state.
 */
class FakePeer implements Peer {
  connectionState: RTCPeerConnectionState = "new";
  readonly addedTracks: FakeTrack[] = [];
  readonly localDescriptions: RTCSessionDescriptionInit[] = [];
  readonly remoteDescriptions: RTCSessionDescriptionInit[] = [];
  closeCount = 0;
  offerCount = 0;
  /** Settles when the page first asks for its offer. */
  readonly offerRequested = deferred<void>();
  /** The offer the connection makes: at once, unless a test holds it. */
  makeOffer: () => Promise<RTCSessionDescriptionInit> = async () => ({
    type: "offer",
    sdp: "offer-sdp",
  });
  private readonly trackListeners = new Set<TrackListener>();
  private readonly stateListeners = new Set<() => void>();

  addEventListener(type: "track", listener: TrackListener, options: AddEventListenerOptions): void;
  addEventListener(
    type: "connectionstatechange",
    listener: () => void,
    options: AddEventListenerOptions,
  ): void;
  addEventListener(
    type: "track" | "connectionstatechange",
    listener: TrackListener | (() => void),
    options: AddEventListenerOptions,
  ): void {
    const listeners: Set<TrackListener | (() => void)> =
      type === "track" ? this.trackListeners : this.stateListeners;
    listeners.add(listener);
    options.signal?.addEventListener("abort", () => listeners.delete(listener), { once: true });
  }
  addTrack(track: FakeTrack): void {
    this.addedTracks.push(track);
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.offerCount += 1;
    this.offerRequested.resolve();

    return await this.makeOffer();
  }
  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescriptions.push(description);
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescriptions.push(description);
  }
  close(): void {
    this.closeCount += 1;
  }

  /** OpenAI's audio arrives on the connection. */
  track(stream: MediaStream = new MediaStream()): void {
    for (const listener of this.trackListeners) listener({ streams: [stream] });
  }

  /** The connection moves to `state`, as WebRTC reports it. */
  moveTo(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    for (const listener of this.stateListeners) listener();
  }

  /** The call is ready: OpenAI's audio arrives and the connection connects. */
  ready(): void {
    this.track();
    this.moveTo("connected");
  }
}

/**
 * The browser's microphone and WebRTC for a session under test, passed as its `devices`: the
 * microphone is granted at once unless a test holds it, and every call gets the one peer.
 */
export class FakeBrowserMedia {
  readonly microphone = new FakeMicrophone();
  readonly peer = new FakePeer();
  microphoneRequests = 0;
  peersCreated = 0;
  /** How the browser grants the microphone: at once, unless a test holds it. */
  grantMicrophone: () => Promise<FakeMicrophone> = async () => this.microphone;

  readonly devices: BrowserMediaPorts = {
    getUserMedia: async () => {
      this.microphoneRequests += 1;

      return await this.grantMicrophone();
    },
    createPeerConnection: () => {
      this.peersCreated += 1;

      return this.peer;
    },
  };
}
