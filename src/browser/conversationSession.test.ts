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

/** A session whose call is ready: OpenAI's audio arrived, its connection connected, its answer applied. */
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

/** Each way a session stops preparing without being disposed. */
const waysToStopPreparing: readonly (readonly [
  string,
  (session: BrowserConversationSession) => void,
])[] = [
  ["begins ending", (session) => session.beginEnding("hard_stop")],
  ["begins a graceful ending", (session) => session.beginEnding("graceful_agent_completion")],
  ["stops the microphone", (session) => session.stopMicrophone()],
];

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

  it.each(waysToStopPreparing)(
    "releases the microphone and yields no offer when it %s during permission",
    async (_name, end) => {
      const harness = sessionOn();
      const microphone = deferred<FakeMicrophone>();
      harness.media.grantMicrophone = () => microphone.promise;
      const setup = harness.session.prepare();
      end(harness.session);
      microphone.resolve(harness.stream);
      await expect(setup).rejects.toMatchObject({ name: "AbortError" });
      expect(harness.stream.track.readyState).toBe("ended");
      expect(harness.media.peersCreated).toBe(0);
      expect(harness.peer.localDescriptions).toEqual([]);
      expect(document.querySelector("audio")).toBeNull();
    },
  );

  it.each(waysToStopPreparing)(
    "creates no peer when it %s as the microphone becomes ready",
    async (_name, end) => {
      const harness = sessionOn({
        onStage: (stage) => {
          if (stage === "microphoneReady") end(harness.session);
        },
      });
      await expect(harness.session.prepare()).rejects.toMatchObject({ name: "AbortError" });
      expect(harness.stream.track.readyState).toBe("ended");
      expect(harness.media.peersCreated).toBe(0);
      expect(document.querySelector("audio")).toBeNull();
    },
  );

  it.each(waysToStopPreparing)(
    "applies no local description when it %s while the offer is made",
    async (_name, end) => {
      const harness = sessionOn();
      const offer = deferred<RTCSessionDescriptionInit>();
      harness.peer.makeOffer = () => offer.promise;
      const setup = harness.session.prepare();
      await harness.peer.offerRequested.promise;
      end(harness.session);
      offer.resolve({ type: "offer", sdp: "original-offer" });
      await expect(setup).rejects.toMatchObject({ name: "AbortError" });
      expect(harness.peer.localDescriptions).toEqual([]);
      expect(harness.stream.track.readyState).toBe("ended");
      expect(harness.peer.closeCount).toBe(1);
    },
  );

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
    const { stream, session } = await nativeReady({ interruption: "allowed" });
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
      session.observeOpenAiEvent(event);
      expect(stream.track.enabled).toBe(true);
    }

    // Ending still stops it.
    session.beginEnding("hard_stop");
    expect(stream.track.readyState).toBe("ended");
    session.dispose();
  });

  it("switches the microphone off on the relayed response.created, and back on once the reply finished playing", async () => {
    const { stream, session } = await liveAfterOpening();
    relay(session, ["response.created"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.started", "response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.stopped"]);
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("turns the microphone back on after a reply the runtime cancels, with or without audio", async () => {
    const { stream, session } = await liveAfterOpening();
    relay(session, ["response.created"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["response.done"]);
    expect(stream.track.enabled).toBe(true);
    relay(session, ["response.created", "output_audio_buffer.started", "response.done"]);
    expect(stream.track.enabled).toBe(false);
    relay(session, ["output_audio_buffer.cleared"]);
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  describe("with OpenAI's events as Runtime relays them", () => {
    /** Delivers the relayed events in order, and returns whether the microphone was on after each. */
    function deliver(
      harness: Awaited<ReturnType<typeof liveAfterOpening>>,
      events: readonly string[],
    ): boolean[] {
      return events.map((event) => {
        harness.session.observeOpenAiEvent(event);

        return harness.stream.track.enabled;
      });
    }

    it("keeps the microphone off while a reply plays when a second reply is created and cancelled", async () => {
      const harness = await liveAfterOpening();
      const whilePlaying = deliver(harness, [
        "response.created",
        "output_audio_buffer.started",
        "response.output_audio_transcript.delta",
        // The participant spoke as the reply started: OpenAI creates a second reply, which
        // Runtime cancels while the first one's audio still plays.
        "response.created",
        "response.done",
        "response.output_audio_transcript.delta",
        "response.done",
      ]);
      expect(whilePlaying).toEqual(whilePlaying.map(() => false));
      expect(deliver(harness, ["output_audio_buffer.stopped"])).toEqual([true]);
      harness.session.dispose();
    });

    it("turns the microphone back on when a reply whose audio was cleared, and whose text went on, is done", async () => {
      const harness = await liveAfterOpening();
      deliver(harness, [
        "response.created",
        "output_audio_buffer.started",
        "response.output_audio_transcript.delta",
        "output_audio_buffer.cleared",
        "response.output_audio_transcript.delta",
      ]);
      expect(deliver(harness, ["response.done"]).at(-1)).toBe(true);
      harness.session.dispose();
    });

    it("turns the microphone back on when a reply cancelled after some text, before any audio, is done", async () => {
      const harness = await liveAfterOpening();
      const beforeDone = deliver(harness, [
        "response.created",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_audio_transcript.delta",
      ]);
      expect(beforeDone).toEqual(beforeDone.map(() => false));
      expect(deliver(harness, ["response.done"]).at(-1)).toBe(true);
      harness.session.dispose();
    });

    it("turns the microphone back on when a second reply is done after audio that was cleared twice", async () => {
      const harness = await liveAfterOpening();
      deliver(harness, [
        "response.created",
        "output_audio_buffer.started",
        "output_audio_buffer.cleared",
        "output_audio_buffer.started",
        "response.created",
        "output_audio_buffer.cleared",
      ]);
      expect(deliver(harness, ["response.done"]).at(-1)).toBe(true);
      harness.session.dispose();
    });
  });

  it("keeps the microphone closed at Live while relayed output still plays", async () => {
    const { stream, session } = await nativeReady();
    relay(session, [
      "response.created",
      "output_audio_buffer.started",
      "output_audio_buffer.stopped",
      "response.created",
    ]);
    session.setStartupDisposition("succeeded");
    expect(stream.track.enabled).toBe(false);
    relay(session, ["response.done"]);
    expect(stream.track.enabled).toBe(true);
    session.dispose();
  });

  it("asks for no microphone once the session began ending before it prepared", async () => {
    const harness = sessionOn();
    harness.session.beginEnding("hard_stop");
    await expect(harness.session.prepare()).rejects.toMatchObject({ name: "AbortError" });
    expect(harness.media.microphoneRequests).toBe(0);
    expect(harness.media.peersCreated).toBe(0);
  });

  it("does not go Live until the connection is connected", async () => {
    const ready = vi.fn();
    const { session, peer } = sessionOn({ onReady: ready });
    await session.prepare();
    peer.track();
    await session.applyAnswer("answer");
    session.setStartupDisposition("succeeded");
    peer.moveTo("connecting");
    expect(session.liveReady).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    peer.moveTo("connected");
    expect(session.liveReady).toBe(true);
    expect(ready).toHaveBeenCalledOnce();
    session.dispose();
  });

  it("does not enter Live while the connection is disconnected", async () => {
    const ready = vi.fn();
    const { session, peer } = sessionOn({ onReady: ready });
    await session.prepare();
    peer.track();
    peer.moveTo("connected");
    peer.moveTo("disconnected");
    await session.applyAnswer("answer");
    session.setStartupDisposition("succeeded");
    expect(session.liveReady).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    peer.moveTo("connected");
    expect(session.liveReady).toBe(true);
    expect(ready).toHaveBeenCalledOnce();
    session.dispose();
  });

  it("keeps sending media-ready through a disconnection before Live, and goes Live once reconnected", async () => {
    vi.useFakeTimers();
    const ready = vi.fn();
    const { session, peer } = sessionOn({ onReady: ready });
    const sentWhile: RTCPeerConnectionState[] = [];
    let accepted = false;
    await session.prepare();
    session.setMediaReadyTransport(async () => {
      sentWhile.push(peer.connectionState);

      return accepted;
    });
    peer.ready();
    await session.applyAnswer("answer");
    expect(sentWhile).toEqual(["connected"]);

    // Two retries fall due during the disconnection: the second one is accepted.
    peer.moveTo("disconnected");
    await vi.advanceTimersByTimeAsync(500);
    accepted = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(sentWhile).toEqual(["connected", "disconnected", "disconnected"]);

    // The Run is live, but the session waits for its connection.
    session.setStartupDisposition("succeeded");
    expect(session.liveReady).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    peer.moveTo("connected");
    expect(session.liveReady).toBe(true);
    expect(ready).toHaveBeenCalledOnce();

    // Accepted once, media-ready is not sent again.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sentWhile).toHaveLength(3);
    session.dispose();
  });

  it("retries media-ready after a connection that dropped and recovered before Live", async () => {
    vi.useFakeTimers();
    const { session, peer } = sessionOn();
    const sentWhile: RTCPeerConnectionState[] = [];
    await session.prepare();
    session.setMediaReadyTransport(async () => {
      sentWhile.push(peer.connectionState);

      return sentWhile.length === 3;
    });
    peer.ready();
    await session.applyAnswer("answer");
    peer.moveTo("disconnected");
    await vi.advanceTimersByTimeAsync(500);
    peer.moveTo("connected");
    await vi.advanceTimersByTimeAsync(500);
    expect(sentWhile).toEqual(["connected", "disconnected", "connected"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sentWhile).toHaveLength(3);
    session.dispose();
  });

  it("never becomes ready again once the connection failed before Live", async () => {
    vi.useFakeTimers();
    const ready = vi.fn();
    const { session, peer } = sessionOn({ onReady: ready });
    let attempts = 0;
    await session.prepare();
    session.setMediaReadyTransport(async () => {
      attempts += 1;

      return false;
    });
    peer.ready();
    await session.applyAnswer("answer");
    peer.moveTo("disconnected");
    peer.moveTo("failed");
    peer.moveTo("connected");
    session.setStartupDisposition("succeeded");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(1);
    expect(session.nativeReady).toBe(false);
    expect(session.liveReady).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    session.dispose();
  });

  it("stays Live through a transient disconnection once Live, and ends on failed", async () => {
    const { session, peer } = await liveAfterOpening();
    peer.moveTo("disconnected");
    expect(session.liveReady).toBe(true);
    peer.moveTo("connected");
    expect(session.liveReady).toBe(true);
    peer.moveTo("failed");
    expect(session.liveReady).toBe(false);
    peer.moveTo("connected");
    expect(session.liveReady).toBe(false);
    session.dispose();
  });

  it("stops readiness when the connection closes", async () => {
    vi.useFakeTimers();
    const { session, peer } = sessionOn();
    const signals: AbortSignal[] = [];
    await session.prepare();
    session.setMediaReadyTransport(async (signal) => {
      signals.push(signal);

      return false;
    });
    peer.ready();
    await session.applyAnswer("answer");
    await vi.advanceTimersByTimeAsync(600);
    const attempts = signals.length;
    expect(attempts).toBeGreaterThan(0);
    peer.moveTo("closed");
    expect(signals.at(-1)?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signals).toHaveLength(attempts);
    expect(session.nativeReady).toBe(false);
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

  it("contains a hard stop immediately and rejects stale playback readiness", async () => {
    const settled: string[] = [];
    const { stream, peer, session } = await nativeReady({
      onPlaybackSettled: () => settled.push("settled"),
    });
    session.setStartupDisposition("succeeded");
    relay(session, ["response.created", "output_audio_buffer.started"]);
    session.beginEnding("hard_stop");
    expect(stream.track.readyState).toBe("ended");
    expect(document.querySelector("audio")).toBeNull();
    // Neither another hard stop nor a graceful completion brings playback back.
    session.beginEnding("hard_stop");
    session.beginEnding("graceful_agent_completion");
    session.observeOpenAiEvent("output_audio_buffer.stopped");
    peer.track();
    expect(stream.track.enabled).toBe(false);
    expect(document.querySelector("audio")).toBeNull();
    expect(session.liveReady).toBe(false);
    expect(settled).toEqual([]);
    expect(peer.closeCount).toBe(0);
    session.dispose();
  });

  it("lets a graceful agent completion's output play to its end, then reports its playback settled once", async () => {
    const settled: string[] = [];
    const { stream, peer, session } = await liveAfterOpening({
      onPlaybackSettled: () => settled.push("settled"),
    });
    // The farewell is playing when Runtime's Ending arrives.
    relay(session, ["response.created", "output_audio_buffer.started"]);
    expect(session.playbackSettled).toBe(false);
    session.beginEnding("graceful_agent_completion");
    const audio = document.querySelector("audio");
    expect({
      microphone: stream.track.readyState,
      live: session.liveReady,
      playing: audio !== null && !audio.muted && audio.srcObject !== null,
      settled,
    }).toEqual({ microphone: "ended", live: false, playing: true, settled: [] });
    session.beginEnding("graceful_agent_completion");
    relay(session, ["response.done"]);
    expect(settled).toEqual([]);
    relay(session, ["output_audio_buffer.stopped"]);
    expect(session.playbackSettled).toBe(true);
    expect(settled).toEqual(["settled"]);
    // The client releases the call; nothing reports the settling again.
    relay(session, ["response.created", "output_audio_buffer.stopped"]);
    session.beginEnding("graceful_agent_completion");
    expect(settled).toEqual(["settled"]);
    expect(peer.closeCount).toBe(0);
    session.dispose();
    expect(peer.closeCount).toBe(1);
  });

  it("reports a graceful agent completion's playback settled at once when nothing plays", async () => {
    const settled: string[] = [];
    const { stream, session } = await liveAfterOpening({
      onPlaybackSettled: () => settled.push("settled"),
    });
    expect(session.playbackSettled).toBe(true);
    session.beginEnding("graceful_agent_completion");
    expect(settled).toEqual(["settled"]);
    expect(stream.track.readyState).toBe("ended");
    expect(document.querySelector("audio")).toBeInstanceOf(HTMLAudioElement);
    session.dispose();
  });

  it("stops a graceful ending's playback at once on a hard stop, which never reports it settled", async () => {
    const settled: string[] = [];
    const { session } = await liveAfterOpening({
      onPlaybackSettled: () => settled.push("settled"),
    });
    relay(session, ["response.created", "output_audio_buffer.started"]);
    session.beginEnding("graceful_agent_completion");
    expect(document.querySelector("audio")).toBeInstanceOf(HTMLAudioElement);
    // The participant's Stop during the farewell.
    session.beginEnding("hard_stop");
    expect(document.querySelector("audio")).toBeNull();
    relay(session, ["output_audio_buffer.stopped"]);
    expect(settled).toEqual([]);
    session.dispose();
  });

  it("releases a graceful ending whose playback never settles on the cleanup bound", async () => {
    vi.useFakeTimers();
    const settled: string[] = [];
    const { peer, session } = await liveAfterOpening({
      onPlaybackSettled: () => settled.push("settled"),
    });
    relay(session, ["response.created", "output_audio_buffer.started"]);
    session.beginEnding("graceful_agent_completion");
    await vi.advanceTimersByTimeAsync(24_999);
    expect(peer.closeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.closeCount).toBe(1);
    expect(document.querySelector("audio")).toBeNull();
    expect(settled).toEqual([]);
  });

  it("cancels participation observation on the cleanup bound without claiming server outcome", async () => {
    vi.useFakeTimers();
    const disposed = vi.fn();
    const observation = vi.fn();
    const { peer, stream, session } = sessionOn({ onDisposed: disposed });
    await session.prepare();
    session.retainObservation(observation);
    session.beginEnding("hard_stop");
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
