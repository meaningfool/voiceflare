import type { BrowserMediaPorts } from "../conversationSession";

type Peer = ReturnType<BrowserMediaPorts["createPeerConnection"]>;

type TrackListener = Parameters<Peer["addEventListener"]>[1];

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

/** The call's `oai-events` data channel: connecting until the provider opens it. */
class FakeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";

  /** OpenAI opens the channel. */
  open(): void {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }

  /** An OpenAI server event on the channel, ahead of its relay; a string is sent as it is. */
  receive<Message>(event: Message): void {
    const data = typeof event === "string" ? event : JSON.stringify(event);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

/**
 * The WebRTC connection to OpenAI, at the call's edge: it keeps what the page gives it, answers its
 * offer, and lets the test deliver OpenAI's audio and open its data channel.
 */
class FakePeer implements Peer {
  readonly channel = new FakeDataChannel();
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

  addEventListener(
    _type: "track",
    listener: TrackListener,
    options: AddEventListenerOptions,
  ): void {
    this.trackListeners.add(listener);
    options.signal?.addEventListener("abort", () => this.trackListeners.delete(listener), {
      once: true,
    });
  }
  createDataChannel(): FakeDataChannel {
    return this.channel;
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

  /** The call is ready: OpenAI's audio arrives and its data channel opens. */
  ready(): void {
    this.track();
    this.channel.open();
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
