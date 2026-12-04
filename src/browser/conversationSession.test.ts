// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserConversationSession } from "./conversationSession";

class Track {
  enabled = true;
  readyState = "live";
  stop(): void {
    this.readyState = "ended";
  }
}

class Stream {
  readonly track = new Track();
  getAudioTracks(): Track[] {
    return [this.track];
  }
  getTracks(): Track[] {
    return [this.track];
  }
}

class Channel extends EventTarget {
  readyState = "connecting";
}

/** The fields of OpenAI's server events these tests send; `type` may be malformed on purpose. */
type ServerEvent = Readonly<{
  type?: string | number;
  event_id?: string;
  response_id?: string;
  response?: Readonly<{ id: string; status?: string }>;
}>;

class Peer extends EventTarget {
  readonly channel = new Channel();
  /** An OpenAI server event on the call's own data channel, ahead of its relay. */
  direct(event: ServerEvent | string): void {
    const body = typeof event === "string" ? event : JSON.stringify(event);
    this.channel.dispatchEvent(new MessageEvent("message", { data: body }));
  }
  readonly close = vi.fn();
  readonly addTrack = vi.fn();
  readonly createOffer = vi.fn(async () => ({ type: "offer", sdp: "original-offer" }));
  readonly setLocalDescription = vi.fn(async () => undefined);
  readonly setRemoteDescription = vi.fn(async () => undefined);
  createDataChannel(): Channel {
    return this.channel;
  }
  track(stream: MediaStream): void {
    const event = new Event("track");
    Object.defineProperty(event, "streams", { value: [stream] });
    this.dispatchEvent(event);
  }
}

function mediaHarness() {
  const stream = new Stream();
  const peer = new Peer();
  const getUserMedia = vi.fn(async () => stream);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });

  const createPeer = vi.fn(function () {
    return peer;
  });

  vi.stubGlobal("RTCPeerConnection", createPeer);

  return { stream, peer, getUserMedia, createPeer };
}

/** A Live session whose opening has finished playing, by its relayed events: the microphone is on. */
async function liveAfterOpening(
  options: ConstructorParameters<typeof BrowserConversationSession>[0] = {},
) {
  const harness = mediaHarness();
  const session = new BrowserConversationSession(options);
  await session.prepare();
  harness.peer.channel.readyState = "open";
  harness.peer.track(new MediaStream());
  await session.applyAnswer("answer");
  session.setStartupDisposition("succeeded");
  relay(session, [
    "response.created",
    "output_audio_buffer.started",
    "response.done",
    "output_audio_buffer.stopped",
  ]);
  expect(harness.stream.track.enabled).toBe(true);

  return { ...harness, session };
}

/** The same events as Runtime relays them through the application's event stream. */
function relay(session: BrowserConversationSession, events: readonly string[]): void {
  for (const event of events) session.observeOpenAiEvent(event);
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("Deferred promise not initialized");
  };

  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("browser participation resource ownership", () => {
  it("disposes during microphone permission without ever creating a peer", async () => {
    const harness = mediaHarness();
    const microphone = deferred<Stream>();
    harness.getUserMedia.mockReturnValue(microphone.promise);
    const session = new BrowserConversationSession();
    const setup = session.prepare();
    const rejected = expect(setup).rejects.toMatchObject({ name: "AbortError" });
    session.dispose();
    microphone.resolve(harness.stream);
    await rejected;
    expect(harness.stream.track.readyState).toBe("ended");
    expect(harness.createPeer).not.toHaveBeenCalled();
    expect(document.querySelector("audio")).toBeNull();
  });

  it("does not apply a late offer or recreate resources after setup disposal", async () => {
    const harness = mediaHarness();
    const offer = deferred<{ type: string; sdp: string }>();
    harness.peer.createOffer.mockReturnValue(offer.promise);
    const session = new BrowserConversationSession();
    const setup = session.prepare();
    const rejected = expect(setup).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(harness.peer.createOffer).toHaveBeenCalledOnce());
    session.dispose();
    offer.resolve({ type: "offer", sdp: "original-offer" });
    await rejected;
    expect(harness.peer.setLocalDescription).not.toHaveBeenCalled();
    expect(harness.peer.close).toHaveBeenCalledOnce();
    expect(harness.stream.track.readyState).toBe("ended");
  });

  it("stops readiness retries and aborts their transport at the original fifteen-second bound", async () => {
    vi.useFakeTimers();
    const { peer } = mediaHarness();
    const sendReady = vi.fn(async (_signal: AbortSignal) => false);
    const session = new BrowserConversationSession();
    await session.prepare();
    session.setMediaReadyTransport(sendReady);
    peer.channel.readyState = "open";
    peer.track(new MediaStream());
    await session.applyAnswer("answer");
    session.setStartupDisposition("succeeded");

    await vi.advanceTimersByTimeAsync(14_999);
    expect(sendReady.mock.calls.length).toBeGreaterThan(1);
    const lastSignal = sendReady.mock.calls.at(-1)?.[0];
    expect(lastSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(lastSignal?.aborted).toBe(true);
    const attemptsAtCutoff = sendReady.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendReady).toHaveBeenCalledTimes(attemptsAtCutoff);
    expect(session.liveReady).toBe(true);
    session.dispose();
  });

  it("keeps the microphone off from Live until the opening has finished playing", async () => {
    const { stream, peer } = mediaHarness();
    const ready = vi.fn();
    const session = new BrowserConversationSession({ onReady: ready });
    await session.prepare();
    peer.channel.readyState = "open";
    peer.track(new MediaStream());
    await session.applyAnswer("answer");
    session.setStartupDisposition("succeeded");
    expect(ready).toHaveBeenCalledOnce();
    // The opening's audio is already playing; none of its provider events has arrived.
    expect(stream.track.enabled).toBe(false);
    session.observeOpenAiEvent("response.created");
    session.observeOpenAiEvent("output_audio_buffer.started");
    session.observeOpenAiEvent("response.done");
    expect(stream.track.enabled).toBe(false);
    session.observeOpenAiEvent("output_audio_buffer.stopped");
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("keeps the microphone on from Live while the interviewer speaks when the Run allows interruption", async () => {
    const { stream, peer } = mediaHarness();
    const session = new BrowserConversationSession({ interruption: "allowed" });
    await session.prepare();
    peer.channel.readyState = "open";
    peer.track(new MediaStream());
    await session.applyAnswer("answer");
    expect(stream.track.enabled).toBe(false);
    session.setStartupDisposition("succeeded");
    // Live opens it, before the opening has played; no interviewer output closes it again.
    expect(stream.track.enabled).toBe(true);

    for (const event of [
      "response.created",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_audio.delta",
      "output_audio_buffer.started",
      "response.done",
      "output_audio_buffer.stopped",
    ]) {
      peer.direct({ type: event, response: { id: "resp_2" } });
      expect(stream.track.enabled).toBe(true);
      session.observeOpenAiEvent(event);
      expect(stream.track.enabled).toBe(true);
    }

    // Ending still stops it.
    session.beginEnding("hard_stop");
    expect(stream.track.readyState).toBe("ended");
    session.dispose();
  });

  it("switches the microphone off on the data channel's response.created, before any relayed event", async () => {
    const { stream, peer, session } = await liveAfterOpening();
    peer.direct({ type: "response.created", event_id: "event_1", response: { id: "resp_2" } });
    expect(stream.track.enabled).toBe(false);
    // The relayed events follow; the microphone comes back on when the relay reports the reply
    // finished playing, as before, even though the data channel reported it first.
    relay(session, ["response.created"]);
    peer.direct({ type: "output_audio_buffer.started", response_id: "resp_2" });
    relay(session, ["output_audio_buffer.started"]);
    peer.direct({ type: "response.done", response: { id: "resp_2", status: "completed" } });
    peer.direct({ type: "output_audio_buffer.stopped", response_id: "resp_2" });
    relay(session, ["response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.stopped"]);
    expect(stream.track.enabled).toBe(true);

    // The next reply starts on the data channel before the relay reports this one finished.
    relay(session, ["response.created", "output_audio_buffer.started", "response.done"]);
    peer.direct({ type: "response.created", response: { id: "resp_4" } });
    relay(session, ["output_audio_buffer.stopped"]);
    expect(stream.track.enabled).toBe(false);
    session.dispose();
  });

  it("switches the microphone off on the relayed response.created when the data channel reports nothing", async () => {
    const { stream, peer, session } = await liveAfterOpening();

    // Messages the session cannot read announce nothing.
    for (const message of ["not json", { type: 42 }, { response: { id: "resp_2" } }])
      peer.direct(message);
    peer.channel.dispatchEvent(new MessageEvent("message", { data: new ArrayBuffer(4) }));
    expect(stream.track.enabled).toBe(true);
    relay(session, ["response.created"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.started", "response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.stopped"]);
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("turns the microphone back on after a reply the runtime cancels, whichever route reports it first", async () => {
    const { stream, peer, session } = await liveAfterOpening();
    // The data channel reports the cancelled reply ahead of its relay.
    peer.direct({ type: "response.created", response: { id: "resp_2" } });
    expect(stream.track.enabled).toBe(false);
    peer.direct({ type: "response.done", response: { id: "resp_2", status: "cancelled" } });
    relay(session, ["response.created", "response.done"]);
    expect(stream.track.enabled).toBe(true);

    // The relay reports a cancelled reply that had started playing before the data channel does.
    relay(session, ["response.created", "output_audio_buffer.started", "response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.cleared"]);
    expect(stream.track.enabled).toBe(true);
    peer.direct({ type: "response.created", response: { id: "resp_3" } });
    expect(stream.track.enabled).toBe(false);
    peer.direct({ type: "output_audio_buffer.started", response_id: "resp_3" });
    peer.direct({ type: "response.done", response: { id: "resp_3", status: "cancelled" } });
    expect(stream.track.enabled).toBe(false);
    peer.direct({ type: "output_audio_buffer.cleared", response_id: "resp_3" });
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("opens the microphone at Live when the opening finished playing before Live", async () => {
    const { stream, peer } = mediaHarness();
    const session = new BrowserConversationSession();
    await session.prepare();
    peer.channel.readyState = "open";
    peer.track(new MediaStream());
    await session.applyAnswer("answer");
    session.observeOpenAiEvent("response.created");
    session.observeOpenAiEvent("output_audio_buffer.started");
    session.observeOpenAiEvent("output_audio_buffer.stopped");
    expect(stream.track.enabled).toBe(false);
    session.setStartupDisposition("succeeded");
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("contains every Runtime Ending immediately and rejects stale playback readiness", async () => {
    const { stream, peer } = mediaHarness();
    const session = new BrowserConversationSession();
    await session.prepare();
    peer.channel.readyState = "open";
    peer.track(new MediaStream());
    await session.applyAnswer("answer");
    session.setStartupDisposition("succeeded");
    session.beginEnding("graceful_agent_completion");
    expect(stream.track.readyState).toBe("ended");
    expect(document.querySelector("audio")).toBeNull();
    session.beginEnding("hard_stop");
    session.observeOpenAiEvent("output_audio_buffer.stopped");
    peer.track(new MediaStream());
    expect(stream.track.enabled).toBe(false);
    expect(document.querySelector("audio")).toBeNull();
    expect(session.liveReady).toBe(false);
    session.dispose();
  });

  it("cancels participation observation on the cleanup bound without claiming server outcome", async () => {
    vi.useFakeTimers();
    const { peer, stream } = mediaHarness();
    const disposed = vi.fn();
    const observation = vi.fn();
    const session = new BrowserConversationSession({ onDisposed: disposed });
    await session.prepare();
    session.retainObservation(observation);
    session.beginEnding("hard_stop");
    expect(peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(stream.track.readyState).toBe("ended");
    expect(observation).toHaveBeenCalledOnce();
    expect(disposed).toHaveBeenCalledOnce();
    session.dispose();
    expect(observation).toHaveBeenCalledOnce();
    const lateObservation = vi.fn();
    session.retainObservation(lateObservation);
    expect(lateObservation).toHaveBeenCalledOnce();
  });
});
