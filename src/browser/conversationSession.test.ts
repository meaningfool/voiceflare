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

  it.each([
    ["begins ending", (session: BrowserConversationSession) => session.beginEnding("hard_stop")],
    [
      "begins a graceful ending",
      (session: BrowserConversationSession) => session.beginEnding("graceful_agent_completion"),
    ],
    ["stops the microphone", (session: BrowserConversationSession) => session.stopMicrophone()],
  ])(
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

  it("yields no offer when the session begins ending while the offer is made", async () => {
    const harness = sessionOn();
    const offer = deferred<RTCSessionDescriptionInit>();
    harness.peer.makeOffer = () => offer.promise;
    const setup = harness.session.prepare();
    await harness.peer.offerRequested.promise;
    harness.session.beginEnding("hard_stop");
    offer.resolve({ type: "offer", sdp: "original-offer" });
    await expect(setup).rejects.toMatchObject({ name: "AbortError" });
    expect(harness.stream.track.readyState).toBe("ended");
    expect(harness.peer.closeCount).toBe(1);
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
    session.beginEnding("hard_stop");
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

  describe.each([
    ["the data channel first", ["data channel", "relay"]],
    ["the relay first", ["relay", "data channel"]],
    ["the relay alone", ["relay"]],
  ] as const)("with OpenAI's events on %s", (_order, routes) => {
    /**
     * Delivers OpenAI's events on one route after the other, each route all of them in order, and
     * returns whether the microphone was on after each delivery.
     */
    function deliver(
      harness: Awaited<ReturnType<typeof liveAfterOpening>>,
      events: readonly string[],
    ): boolean[] {
      return routes.flatMap((route) =>
        events.map((event) => {
          if (route === "relay") harness.session.observeOpenAiEvent(event);
          else harness.peer.channel.receive({ type: event });

          return harness.stream.track.enabled;
        }),
      );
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
      const stopped = deliver(harness, ["output_audio_buffer.stopped"]);
      expect(stopped).toEqual([...stopped.slice(1).map(() => false), true]);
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
