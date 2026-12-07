// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserConversationSession } from "./conversationSession";
import { deferred, FakeBrowserMedia, type FakeMicrophone } from "./testing/fakeBrowserMedia";

type SessionOptions = NonNullable<ConstructorParameters<typeof BrowserConversationSession>[0]>;

/** A session on the browser's fake microphone and WebRTC. */
function sessionOn(options: Omit<SessionOptions, "devices"> = {}) {
  const media = new FakeBrowserMedia();
  const session = new BrowserConversationSession({ ...options, devices: media.devices });

  return { media, stream: media.microphone, peer: media.peer, session };
}

/** A session whose call is ready: OpenAI's audio arrived, its data channel opened, its answer applied. */
async function nativeReady(options: Omit<SessionOptions, "devices"> = {}) {
  const harness = sessionOn(options);
  await harness.session.prepare();
  harness.peer.ready();
  await harness.session.applyAnswer("answer");

  return harness;
}

/** A Live session whose opening has finished playing, by its relayed events: the microphone is on. */
async function liveAfterOpening(options: Omit<SessionOptions, "devices"> = {}) {
  const harness = await nativeReady(options);
  harness.session.setStartupDisposition("succeeded");
  relay(harness.session, [
    "response.created",
    "output_audio_buffer.started",
    "response.done",
    "output_audio_buffer.stopped",
  ]);
  expect(harness.stream.track.enabled).toBe(true);

  return harness;
}

/** The same events as Runtime relays them through the application's event stream. */
function relay(session: BrowserConversationSession, events: readonly string[]): void {
  for (const event of events) session.observeOpenAiEvent(event);
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("browser participation resource ownership", () => {
  it("disposes during microphone permission without ever creating a peer", async () => {
    const harness = sessionOn();
    const microphone = deferred<FakeMicrophone>();
    harness.media.grantMicrophone = () => microphone.promise;
    const setup = harness.session.prepare();
    harness.session.dispose();
    microphone.resolve(harness.stream);
    await expect(setup).rejects.toMatchObject({ name: "AbortError" });
    expect(harness.stream.track.readyState).toBe("ended");
    expect(harness.media.peersCreated).toBe(0);
    expect(document.querySelector("audio")).toBeNull();
  });

  it("does not apply a late offer or recreate resources after setup disposal", async () => {
    const harness = sessionOn();
    const offer = deferred<RTCSessionDescriptionInit>();
    harness.peer.makeOffer = () => offer.promise;
    const setup = harness.session.prepare();
    await harness.peer.offerRequested.promise;
    harness.session.dispose();
    offer.resolve({ type: "offer", sdp: "original-offer" });
    await expect(setup).rejects.toMatchObject({ name: "AbortError" });
    expect(harness.peer.localDescriptions).toEqual([]);
    expect(harness.peer.closeCount).toBe(1);
    expect(harness.stream.track.readyState).toBe("ended");
  });

  it("offers the microphone's track, off, and applies the provider's answer", async () => {
    const { session, peer, stream } = sessionOn();
    const media = await session.prepare();
    expect(media.offerSdp).toBe("offer-sdp");
    expect(peer.addedTracks).toEqual([stream.track]);
    expect(stream.track.enabled).toBe(false);
    expect(peer.localDescriptions).toEqual([{ type: "offer", sdp: "offer-sdp" }]);
    await session.applyAnswer("answer-sdp");
    expect(peer.remoteDescriptions).toEqual([{ type: "answer", sdp: "answer-sdp" }]);
    session.dispose();
  });

  it("creates no peer when the participant refuses the microphone", async () => {
    const harness = sessionOn();

    harness.media.grantMicrophone = () =>
      Promise.reject(new DOMException("Permission denied", "NotAllowedError"));

    await expect(harness.session.prepare()).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(harness.media.microphoneRequests).toBe(1);
    expect(harness.media.peersCreated).toBe(0);
    expect(document.querySelector("audio")).toBeNull();
  });

  it("stops readiness retries and aborts their transport at the original fifteen-second bound", async () => {
    vi.useFakeTimers();
    const { session, peer } = sessionOn();
    const signals: AbortSignal[] = [];

    const sendReady = async (signal: AbortSignal) => {
      signals.push(signal);

      return false;
    };

    await session.prepare();
    session.setMediaReadyTransport(sendReady);
    peer.ready();
    await session.applyAnswer("answer");
    session.setStartupDisposition("succeeded");

    await vi.advanceTimersByTimeAsync(14_999);
    expect(signals.length).toBeGreaterThan(1);
    const lastSignal = signals.at(-1);
    expect(lastSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(lastSignal?.aborted).toBe(true);
    const attemptsAtCutoff = signals.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signals).toHaveLength(attemptsAtCutoff);
    expect(session.liveReady).toBe(true);
    session.dispose();
  });

  it("keeps the microphone off from Live until the opening has finished playing", async () => {
    const ready = vi.fn();
    const { stream, session } = await nativeReady({ onReady: ready });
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
    const { stream, peer, session } = await nativeReady({ interruption: "allowed" });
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
      peer.channel.receive({ type: event, response: { id: "resp_2" } });
      expect(stream.track.enabled).toBe(true);
      session.observeOpenAiEvent(event);
      expect(stream.track.enabled).toBe(true);
    }

    // Ending still stops it.
    session.beginEnding();
    expect(stream.track.readyState).toBe("ended");
    session.dispose();
  });

  it("switches the microphone off on the data channel's response.created, before any relayed event", async () => {
    const { stream, peer, session } = await liveAfterOpening();
    peer.channel.receive({
      type: "response.created",
      event_id: "event_1",
      response: { id: "resp_2" },
    });
    expect(stream.track.enabled).toBe(false);
    // The relayed events follow; the microphone comes back on when the relay reports the reply
    // finished playing, as before, even though the data channel reported it first.
    relay(session, ["response.created"]);
    peer.channel.receive({ type: "output_audio_buffer.started", response_id: "resp_2" });
    relay(session, ["output_audio_buffer.started"]);
    peer.channel.receive({
      type: "response.done",
      response: { id: "resp_2", status: "completed" },
    });
    peer.channel.receive({ type: "output_audio_buffer.stopped", response_id: "resp_2" });
    relay(session, ["response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.stopped"]);
    expect(stream.track.enabled).toBe(true);

    // The next reply starts on the data channel before the relay reports this one finished.
    relay(session, ["response.created", "output_audio_buffer.started", "response.done"]);
    peer.channel.receive({ type: "response.created", response: { id: "resp_4" } });
    relay(session, ["output_audio_buffer.stopped"]);
    expect(stream.track.enabled).toBe(false);
    session.dispose();
  });

  it("switches the microphone off on the relayed response.created when the data channel reports nothing", async () => {
    const { stream, peer, session } = await liveAfterOpening();

    // Messages the session cannot read announce nothing.
    for (const message of ["not json", { type: 42 }, { response: { id: "resp_2" } }])
      peer.channel.receive(message);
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
    peer.channel.receive({ type: "response.created", response: { id: "resp_2" } });
    expect(stream.track.enabled).toBe(false);
    peer.channel.receive({
      type: "response.done",
      response: { id: "resp_2", status: "cancelled" },
    });
    relay(session, ["response.created", "response.done"]);
    expect(stream.track.enabled).toBe(true);

    // The relay reports a cancelled reply that had started playing before the data channel does.
    relay(session, ["response.created", "output_audio_buffer.started", "response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.cleared"]);
    expect(stream.track.enabled).toBe(true);
    peer.channel.receive({ type: "response.created", response: { id: "resp_3" } });
    expect(stream.track.enabled).toBe(false);
    peer.channel.receive({ type: "output_audio_buffer.started", response_id: "resp_3" });
    peer.channel.receive({
      type: "response.done",
      response: { id: "resp_3", status: "cancelled" },
    });
    expect(stream.track.enabled).toBe(false);
    peer.channel.receive({ type: "output_audio_buffer.cleared", response_id: "resp_3" });
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("opens the microphone at Live when the opening finished playing before Live", async () => {
    const { stream, session } = await nativeReady();
    session.observeOpenAiEvent("response.created");
    session.observeOpenAiEvent("output_audio_buffer.started");
    session.observeOpenAiEvent("output_audio_buffer.stopped");
    expect(stream.track.enabled).toBe(false);
    session.setStartupDisposition("succeeded");
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("contains every Runtime Ending immediately and rejects stale playback readiness", async () => {
    const { stream, peer, session } = await nativeReady();
    session.setStartupDisposition("succeeded");
    session.beginEnding();
    expect(stream.track.readyState).toBe("ended");
    expect(document.querySelector("audio")).toBeNull();
    session.beginEnding();
    session.observeOpenAiEvent("output_audio_buffer.stopped");
    peer.track();
    expect(stream.track.enabled).toBe(false);
    expect(document.querySelector("audio")).toBeNull();
    expect(session.liveReady).toBe(false);
    session.dispose();
  });

  it("cancels participation observation on the cleanup bound without claiming server outcome", async () => {
    vi.useFakeTimers();
    const disposed = vi.fn();
    const observation = vi.fn();
    const { peer, stream, session } = sessionOn({ onDisposed: disposed });
    await session.prepare();
    session.retainObservation(observation);
    session.beginEnding();
    expect(peer.closeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(peer.closeCount).toBe(1);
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
